#!/usr/bin/env python3
"""R&D 091: синтетические изображения → SigLIP-L vision encoder (Janus-1.3B)
→ embeddings для ассоциативной памяти; VLM fallback (Janus understanding).

Веса Janus-1.3B уже в HF-кэше (~/.cache/huggingface/.../Janus-1.3B) — в этом
прогоне новые веса не скачивались. Для запуска нужен локальный код Janus
(https://github.com/deepseek-ai/Janus, MIT) в --janus-code и модель, собранная
из кэша (см. docs/benchmark-visual-memory.md): в конфиге language_config
_attn_implementation='eager' (иначе Janus просит flash_attn на MPS), плюс
совместимость с transformers 4.52 / Python 3.13.

Изображения и embeddings пишутся ВНЕ репозитория (--out, --images-dir).
Скрипт в git — только генерация/замеры; веса не коммитятся.

Пример:
  /tmp/091-venv/bin/python scripts/rnd-visual-encoder.py \
    --janus-code /tmp/091-janus --model-dir /tmp/091-janus/model \
    --out /tmp/091/embeddings.json --images-dir /tmp/091/images
"""
import argparse
import glob
import json
import math
import os
import random
import time

import numpy as np
from PIL import Image, ImageDraw

IMAGE_SIZE = 384
KNOWN = [
    ('circle', (200, 40, 40)),
    ('square', (40, 80, 200)),
    ('triangle', (40, 170, 80)),
    ('diamond', (230, 190, 40)),
    ('star', (150, 70, 200)),
    ('cross', (40, 180, 190)),
    ('ring', (235, 130, 40)),
    ('bars', (200, 70, 160)),
]
UNKNOWN = [
    ('heart', (120, 50, 50)),
    ('arrow', (50, 110, 70)),
    ('moon', (70, 70, 130)),
    ('bolt', (120, 90, 40)),
    ('pentagon', (90, 90, 90)),
]


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument('--janus-code', required=True)
    p.add_argument('--model-dir', required=True)
    p.add_argument('--out', required=True)
    p.add_argument('--images-dir', required=True)
    p.add_argument('--seed', type=int, default=42)
    p.add_argument('--batch-size', type=int, default=8)
    p.add_argument('--no-vlm', action='store_true')
    return p.parse_args()


def draw_shape(draw, shape, color, center, size, angle=0):
    x, y = center
    s = size
    if shape == 'circle':
        draw.ellipse((x - s, y - s, x + s, y + s), fill=color)
    elif shape == 'square':
        draw.rectangle((x - s, y - s, x + s, y + s), fill=color)
    elif shape == 'triangle':
        draw.polygon([(x, y - s), (x - s, y + s * 0.8), (x + s, y + s * 0.8)], fill=color)
    elif shape == 'diamond':
        draw.polygon([(x, y - s), (x + s * 0.8, y), (x, y + s), (x - s * 0.8, y)], fill=color)
    elif shape == 'star':
        pts = []
        for index in range(10):
            radius = s if index % 2 == 0 else s * 0.45
            theta = -math.pi / 2 + index * math.pi / 5
            pts.append((x + radius * math.cos(theta), y + radius * math.sin(theta)))
        draw.polygon(pts, fill=color)
    elif shape == 'cross':
        w = s * 0.38
        draw.rectangle((x - w, y - s, x + w, y + s), fill=color)
        draw.rectangle((x - s, y - w, x + s, y + w), fill=color)
    elif shape == 'ring':
        draw.ellipse((x - s, y - s, x + s, y + s), fill=color)
        draw.ellipse((x - s * 0.5, y - s * 0.5, x + s * 0.5, y + s * 0.5), fill=(250, 250, 250))
    elif shape == 'bars':
        for index in (-1, 0, 1):
            draw.rectangle((x + index * s * 0.62 - s * 0.22, y - s, x + index * s * 0.62 + s * 0.22, y + s), fill=color)
    elif shape == 'heart':
        draw.ellipse((x - s, y - s * 0.9, x - s * 0.1, y + s * 0.1), fill=color)
        draw.ellipse((x + s * 0.1, y - s * 0.9, x + s, y + s * 0.1), fill=color)
        draw.polygon([(x - s * 0.92, y - s * 0.1), (x + s * 0.92, y - s * 0.1), (x, y + s)], fill=color)
    elif shape == 'arrow':
        draw.rectangle((x - s, y - s * 0.22, x + s * 0.25, y + s * 0.22), fill=color)
        draw.polygon([(x + s * 0.2, y - s * 0.7), (x + s, y), (x + s * 0.2, y + s * 0.7)], fill=color)
    elif shape == 'moon':
        draw.ellipse((x - s, y - s, x + s, y + s), fill=color)
        draw.ellipse((x - s * 0.55, y - s * 1.05, x + s * 1.35, y + s * 0.75), fill=(250, 250, 250))
    elif shape == 'bolt':
        draw.polygon([(x + s * 0.15, y - s), (x - s * 0.55, y + s * 0.15), (x - s * 0.05, y + s * 0.15),
                      (x - s * 0.25, y + s), (x + s * 0.55, y - s * 0.15), (x + s * 0.05, y - s * 0.15)], fill=color)
    elif shape == 'pentagon':
        pts = []
        for index in range(5):
            theta = -math.pi / 2 + index * 2 * math.pi / 5
            pts.append((x + s * math.cos(theta), y + s * math.sin(theta)))
        draw.polygon(pts, fill=color)
    else:
        raise ValueError(f'unknown shape {shape}')


def make_image(shape, color, rng, variant='clean', base_center=(192, 192), base_size=105):
    image = Image.new('RGB', (IMAGE_SIZE, IMAGE_SIZE), (250, 250, 250))
    draw = ImageDraw.Draw(image)
    center = list(base_center) if isinstance(base_center, tuple) else list(base_center)
    size = base_size
    shade = 0
    angle = 0
    if variant.startswith('jitter'):
        center[0] += rng.randint(-28, 28)
        center[1] += rng.randint(-28, 28)
        size = int(base_size * rng.uniform(0.82, 1.16))
        shade = rng.randint(-25, 25)
    elif variant == 'noise10' or variant == 'noise20' or variant == 'noise25' or variant == 'noise35':
        shade = rng.randint(-15, 15)
    elif variant == 'view':
        angle = rng.choice([-28, -22, 22, 28])
        size = int(base_size * 0.85)
    color = tuple(max(0, min(255, value + shade)) for value in color)
    draw_shape(draw, shape, color, tuple(center), size, angle)
    if angle != 0:
        image = image.rotate(angle, resample=Image.BICUBIC, fillcolor=(250, 250, 250))
    array = np.asarray(image).astype(np.float32) / 255.0
    if variant == 'noise10':
        array = np.clip(array + np.random.default_rng(rng.randint(1, 10**9)).normal(0, 0.10, array.shape), 0, 1)
    elif variant == 'noise20':
        array = np.clip(array + np.random.default_rng(rng.randint(1, 10**9)).normal(0, 0.20, array.shape), 0, 1)
    elif variant == 'noise25':
        array = np.clip(array + np.random.default_rng(rng.randint(1, 10**9)).normal(0, 0.25, array.shape), 0, 1)
    elif variant == 'noise35':
        array = np.clip(array + np.random.default_rng(rng.randint(1, 10**9)).normal(0, 0.35, array.shape), 0, 1)
    elif variant == 'occl30':
        x0 = rng.choice([0, 230]); y0 = rng.choice([0, 230]); side = 150
        array[y0:y0 + side, x0:x0 + side] = 0.98
    elif variant == 'occl45':
        x0 = rng.choice([0, 210]); y0 = rng.choice([0, 210]); side = 175
        array[y0:y0 + side, x0:x0 + side] = 0.0
    elif variant == 'partial':
        crop = int(IMAGE_SIZE * 0.6)
        offset = (IMAGE_SIZE - crop) // 2
        array = np.asarray(image.crop((offset, offset, offset + crop, offset + crop)).resize((IMAGE_SIZE, IMAGE_SIZE), Image.BICUBIC)).astype(np.float32) / 255.0
    return array


def variant_list():
    return {
        'calibration': ['jitter1', 'noise10'],
        'test': ['jitter2', 'noise20', 'noise35', 'occl30', 'occl45', 'partial', 'view'],
        'unknown': ['clean', 'noise25', 'occl30', 'view'],
    }


def main():
    args = parse_args()
    import sys
    sys.path.insert(0, args.janus_code)
    import torch
    from janus.models import MultiModalityCausalLM, VLChatProcessor

    torch.manual_seed(args.seed)
    rng = random.Random(args.seed)
    os.makedirs(args.images_dir, exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)

    # ---- Генерация изображений ----
    samples = []  # {split, class, ground_truth, shape, variant, path, array}
    for split, variants in variant_list().items():
        pool = KNOWN if split in ('calibration', 'test') else UNKNOWN
        for shape, color in pool:
            for variant in variants:
                if split == 'test' and variant == 'jitter2':
                    pass
                array = make_image(shape, color, rng, variant=variant)
                name = f'{split}__{shape}__{variant}.png'
                path = os.path.join(args.images_dir, name)
                Image.fromarray((array * 255).astype(np.uint8)).save(path)
                samples.append({'split': split, 'class': shape, 'variant': variant, 'path': path, 'array': array})
    # Прототипы: по одному clean-изображению на known-класс.
    for shape, color in KNOWN:
        array = make_image(shape, color, rng, variant='clean', base_center=(192, 192), base_size=105)
        path = os.path.join(args.images_dir, f'prototype__{shape}__clean.png')
        Image.fromarray((array * 255).astype(np.uint8)).save(path)
        samples.append({'split': 'prototype', 'class': shape, 'variant': 'clean', 'path': path, 'array': array})
    print(f'изображений: {len(samples)} (prototype {len(KNOWN)}, calibration {len(KNOWN) * 2}, test {len(KNOWN) * 7}, unknown {len(UNKNOWN) * 4})')

    device = 'mps' if torch.backends.mps.is_available() else 'cpu'
    processor = VLChatProcessor.from_pretrained(args.model_dir)
    t0 = time.time()
    model = MultiModalityCausalLM.from_pretrained(args.model_dir, torch_dtype=torch.bfloat16).eval().to(device)
    load_ms = round((time.time() - t0) * 1000)

    def embed_arrays(arrays, batch_size):
        embeddings = []
        encode_ms = []
        for start in range(0, len(arrays), batch_size):
            batch = arrays[start:start + batch_size]
            tensor = torch.stack([torch.from_numpy(array).permute(2, 0, 1).float() for array in batch])
            tensor = (tensor / 0.5 - 1.0).to(device=device, dtype=torch.bfloat16)
            started = time.time()
            with torch.no_grad():
                features = model.vision_model(tensor)  # [B, 576, 1024] SigLIP-L/16-384
                if features.dim() == 3:
                    features = features.mean(dim=1)
                features = torch.nn.functional.normalize(features.float(), dim=-1)
                if device == 'mps':
                    torch.mps.synchronize()
            encode_ms.append((time.time() - started) * 1000)
            embeddings.extend([row.cpu().tolist() for row in features])
        return embeddings, encode_ms

    started = time.time()
    embeddings, batch_ms = embed_arrays([sample['array'] for sample in samples], args.batch_size)
    total_ms = (time.time() - started) * 1000
    for sample, embedding in zip(samples, embeddings):
        sample['embedding'] = [round(value, 6) for value in embedding]
    dim = len(embeddings[0])
    print(f'encode: {len(samples)} изображений за {total_ms:.0f} мс ({total_ms / len(samples):.1f} мс/изобр., dim={dim}, device={device})')

    # ---- VLM fallback: Janus understanding по unknown-классам (clean) ----
    vlm = []
    if not args.no_vlm:
        for shape, _color in UNKNOWN:
            sample = next(item for item in samples if item['split'] == 'unknown' and item['class'] == shape and item['variant'] == 'clean')
            image = Image.open(sample['path']).convert('RGB')
            conversation = [
                {'role': '<|User|>', 'content': '<image_placeholder>\nWhat is the main object in the image? Answer with one word.', 'images': [image]},
                {'role': '<|Assistant|>', 'content': ''},
            ]
            prepare = processor(conversations=conversation, images=[image], force_batchify=True).to(device)
            started = time.time()
            with torch.no_grad():
                inputs_embeds = model.prepare_inputs_embeds(
                    input_ids=prepare.input_ids,
                    pixel_values=prepare.pixel_values,
                    images_seq_mask=prepare.images_seq_mask,
                    images_emb_mask=prepare.images_emb_mask,
                )
                output = model.language_model.generate(
                    inputs_embeds=inputs_embeds,
                    attention_mask=prepare.attention_mask,
                    pad_token_id=processor.tokenizer.eos_token_id,
                    bos_token_id=processor.tokenizer.bos_token_id,
                    eos_token_id=processor.tokenizer.eos_token_id,
                    max_new_tokens=12,
                    do_sample=False,
                    use_cache=True,
                )
                if device == 'mps':
                    torch.mps.synchronize()
            answer = processor.tokenizer.decode(output[0].cpu().tolist(), skip_special_tokens=True).strip()
            vlm.append({'class': shape, 'variant': 'clean', 'answer': answer, 'ms': round((time.time() - started) * 1000, 1)})
            print(f'VLM fallback {shape}: {answer!r} ({vlm[-1]["ms"]} мс)')
    else:
        print('VLM fallback пропущен (--no-vlm)')

    # ---- Сборка JSON ----
    def grouped(split):
        result = []
        classes = KNOWN if split in ('prototype', 'calibration', 'test') else UNKNOWN
        for shape, color in classes:
            items = [sample for sample in samples if sample['split'] == split and sample['class'] == shape]
            entry = {'class': shape, 'color': list(color)}
            if split == 'prototype':
                entry['prototype'] = {'variant': items[0]['variant'], 'embedding': items[0]['embedding']}
            else:
                entry['queries'] = [{'variant': item['variant'], 'embedding': item['embedding']} for item in items]
            if split == 'unknown':
                entry['vlm'] = next((item for item in vlm if item['class'] == shape), None)
            result.append(entry)
        return result

    payload = {
        'meta': {
            'task': '091',
            'encoder': 'deepseek-ai/Janus-1.3B vision tower (SigLIP-L/16-384, mean-pool, L2-normalized)',
            'model': args.model_dir,
            'dim': dim,
            'image_size': IMAGE_SIZE,
            'seed': args.seed,
            'device': device,
            'model_load_ms': load_ms,
            'encode_total_ms': round(total_ms, 1),
            'encode_ms_per_image': round(total_ms / len(samples), 2),
            'encode_batch_ms': [round(value, 1) for value in batch_ms],
            'vlm': 'Janus-1.3B understanding (image + question, greedy, max_new_tokens=12)',
            'vlm_ms': [item['ms'] for item in vlm],
            'generated_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
            'note': 'изображения синтетические (PIL); embeddings/изображения — вне репозитория',
        },
        'known': {
            'prototypes': grouped('prototype'),
            'calibration': grouped('calibration'),
            'test': grouped('test'),
        },
        'unknown': grouped('unknown'),
        'vlm': vlm,
    }
    with open(args.out, 'w', encoding='utf-8') as handle:
        json.dump(payload, handle, ensure_ascii=False)
    print(f'embeddings: {args.out} ({os.path.getsize(args.out) / 1048576:.1f} МБ)')


if __name__ == '__main__':
    main()
