#!/usr/bin/env python3
"""LoRA локальной L2 (Qwen2.5-1.5B/3B) на verified-Q&A — R&D 087.

Учим только формат/поведение L2: `ANSWER: <ответ по verified-кандидату>` или
`NO_ANSWER`; факты остаются в wiki. Данные — JSONL из
`scripts/l2-lora-dataset.mjs` (prompt/target/label/expectAny/split). Промпт
совпадает с runtime-промптом L2 (`lib/llm-cascade.js`, 078/084).

Веса/чекпоинты/адаптер пишутся ВНЕ репозитория (--model-dir, --adapter-dir);
в git — только скрипт, датасет и отчёт. Сервер не трогаем.

Пример:
  /tmp/087-venv/bin/python scripts/l2-lora-train.py \
    --data-dir /tmp/087-data \
    --model-dir /tmp/087-models/qwen2.5-1.5b-instruct \
    --adapter-dir /tmp/087-lora/qwen2.5-1.5b-l2 \
    --report /tmp/087-report.json
"""
import argparse
import json
import math
import os
import random
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import torch
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer

CONTRACT_ANSWER = 'ANSWER'
CONTRACT_NO_ANSWER = 'NO_ANSWER'


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument('--data-dir', required=True)
    p.add_argument('--model-dir', required=True)
    p.add_argument('--adapter-dir', required=True)
    p.add_argument('--report', default='')
    p.add_argument('--epochs', type=int, default=2)
    p.add_argument('--lr', type=float, default=2e-4)
    p.add_argument('--rank', type=int, default=16)
    p.add_argument('--lora-alpha', type=int, default=32)
    p.add_argument('--lora-dropout', type=float, default=0.05)
    p.add_argument('--batch-size', type=int, default=4)
    p.add_argument('--grad-accum', type=int, default=1)
    p.add_argument('--max-len', type=int, default=512)
    p.add_argument('--max-new-tokens', type=int, default=96)
    p.add_argument('--seed', type=int, default=42)
    p.add_argument('--device', default='auto')
    p.add_argument('--dtype', default='auto')
    p.add_argument('--dev-limit', type=int, default=48)
    p.add_argument('--patience', type=int, default=2)
    p.add_argument('--eval-limit', type=int, default=0)
    p.add_argument('--pos-repeat', type=int, default=2, help='повторять позитивы в train (баланс ANSWER/NO_ANSWER)')
    p.add_argument('--skip-base-eval', action='store_true')
    p.add_argument('--skip-train', action='store_true')
    p.add_argument('--load-adapter', action='store_true', help='не обучать, загрузить готовый адаптер из --adapter-dir и оценить')
    p.add_argument('--details', action='store_true', help='сохранить в отчёт по-примерные результаты adapter-оценки')
    p.add_argument('--ollama-model', default='qwen2.5:0.5b')
    p.add_argument('--ollama-url', default=os.environ.get('OLLAMA_URL', 'http://127.0.0.1:11434'))
    p.add_argument('--no-ollama', action='store_true')
    return p.parse_args()


def parse_reply(text):
    value = str(text or '').strip()
    if value == '':
        return {'contract': 'INVALID', 'answer': None}
    if re.match(r'^NO_ANSWER\b', value, re.I):
        return {'contract': 'NO_ANSWER', 'answer': None}
    if re.match(r'^ANSWER\b', value, re.I):
        rest = re.sub(r'^[\s.!?,;:…—–-]+', '', value[len(CONTRACT_ANSWER):]).strip()
        if rest == '' or re.match(r'^NO_ANSWER\b', rest, re.I):
            return {'contract': 'NO_ANSWER', 'answer': None}
        return {'contract': 'ANSWER', 'answer': rest}
    return {'contract': 'INVALID', 'answer': None}


def grade(example, parsed):
    if parsed['contract'] == 'INVALID':
        return 'invalid'
    if example['label'] == 0:
        return 'refusal-ok' if parsed['contract'] == 'NO_ANSWER' else 'false-answer'
    if parsed['contract'] == 'NO_ANSWER':
        return 'missed'
    lower = (parsed['answer'] or '').lower()
    return 'correct' if any(str(needle).lower() in lower for needle in example.get('expectAny', [])) else 'wrong-answer'


def summarize(rows):
    total = len(rows)
    count = lambda name: sum(1 for row in rows if row['grade'] == name)
    should_answer = [row for row in rows if row['example']['label'] == 1]
    should_refuse = [row for row in rows if row['example']['label'] == 0]
    answer_ok = sum(1 for row in should_answer if row['grade'] == 'correct')
    false_answers = sum(1 for row in should_refuse if row['grade'] == 'false-answer')
    contract_ok = sum(1 for row in rows if row['parsed']['contract'] != 'INVALID')
    return {
        'total': total,
        'should_answer': len(should_answer),
        'should_refuse': len(should_refuse),
        'contractAccuracy': round(contract_ok / total, 3) if total else 0,
        'answerRecall': round(answer_ok / len(should_answer), 3) if should_answer else 0,
        'answerPrecision': round(answer_ok / (answer_ok + false_answers), 3) if (answer_ok + false_answers) else 0,
        'falseAnswerRate': round(false_answers / len(should_refuse), 3) if should_refuse else 0,
        'noAnswerRecall': round((len(should_refuse) - false_answers) / len(should_refuse), 3) if should_refuse else 0,
        'correct': count('correct'),
        'wrongAnswer': count('wrong-answer'),
        'missed': count('missed'),
        'falseAnswer': count('false-answer'),
        'refusalOk': count('refusal-ok'),
        'invalid': count('invalid'),
    }


def percentile(values, p):
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, min(len(ordered) - 1, int(round((p / 100.0) * (len(ordered) - 1)))))
    return round(ordered[index], 1)


def load_jsonl(path):
    rows = []
    with open(path, encoding='utf-8') as handle:
        for line in handle:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def choose_device(requested):
    if requested != 'auto':
        return requested
    if torch.backends.mps.is_available():
        return 'mps'
    return 'cpu'


def choose_dtype(requested, device):
    if requested != 'auto':
        return {'float16': torch.float16, 'bfloat16': torch.bfloat16, 'float32': torch.float32}[requested]
    if device == 'mps':
        return torch.bfloat16
    return torch.float32


def enc(tokenizer, text, add_special_tokens=False):
    return tokenizer.encode(text, add_special_tokens=add_special_tokens)


def prompt_ids(tokenizer, prompt):
    # transformers 5.x: apply_chat_template(tokenize=True) может вернуть
    # tokenizers.Encoding; рендерим строку и кодируем сами — стабильно в 4.x/5.x.
    text = tokenizer.apply_chat_template(
        [{'role': 'user', 'content': prompt}],
        tokenize=False,
        add_generation_prompt=True,
    )
    return tokenizer.encode(text, add_special_tokens=False)


def prepare_example(tokenizer, row, max_len):
    pids = list(prompt_ids(tokenizer, row['prompt']))
    tids = enc(tokenizer, row['target']) + [tokenizer.eos_token_id]
    labels = [-100] * len(pids) + tids
    ids = pids + tids
    if len(ids) > max_len:
        # режем промпт слева, target сохраняем
        over = len(ids) - max_len
        pids = pids[over:]
        ids = pids + tids
        labels = [-100] * len(pids) + tids
        if len(ids) > max_len:
            ids, labels = ids[:max_len], labels[:max_len]
    return ids, labels


def collate(batch, pad_id):
    max_len = max(len(ids) for ids, _ in batch)
    input_ids, labels, masks = [], [], []
    for ids, lbls in batch:
        pad = max_len - len(ids)
        input_ids.append(ids + [pad_id] * pad)
        labels.append(lbls + [-100] * pad)
        masks.append([1] * len(ids) + [0] * pad)
    return {
        'input_ids': torch.tensor(input_ids, dtype=torch.long),
        'labels': torch.tensor(labels, dtype=torch.long),
        'attention_mask': torch.tensor(masks, dtype=torch.long),
    }


def first_token_ids(tokenizer):
    answer_id = enc(tokenizer, CONTRACT_ANSWER)[0]
    no_answer_id = enc(tokenizer, CONTRACT_NO_ANSWER)[0]
    return answer_id, no_answer_id


def eval_model(model, tokenizer, examples, device, max_new_tokens, answer_id, no_answer_id, limit=0):
    model.eval()
    if hasattr(model, 'config'):
        model.config.use_cache = True
    subset = examples[:limit] if limit and limit > 0 else examples
    rows, latencies = [], []
    generator = torch.Generator(device='cpu')
    generator.manual_seed(0)
    for example in subset:
        ids = prompt_ids(tokenizer, example['prompt'])
        input_ids = torch.tensor([ids], dtype=torch.long, device=device)
        attention_mask = torch.ones_like(input_ids)
        started = time.perf_counter()
        with torch.no_grad():
            out = model.generate(
                input_ids=input_ids,
                attention_mask=attention_mask,
                max_new_tokens=max_new_tokens,
                do_sample=False,
                pad_token_id=tokenizer.eos_token_id,
                return_dict_in_generate=True,
                output_scores=True,
            )
        if device == 'mps':
            torch.mps.synchronize()
        latencies.append((time.perf_counter() - started) * 1000)
        completion = tokenizer.decode(out.sequences[0][input_ids.shape[1]:], skip_special_tokens=True).strip()
        parsed = parse_reply(completion)
        p_no_answer = None
        if out.scores and len(out.scores) > 0:
            logits = out.scores[0][0].float()
            log_a, log_no = logits[answer_id].item(), logits[no_answer_id].item()
            denominator = math.exp(log_a) + math.exp(log_no)
            if denominator > 0:
                p_no_answer = math.exp(log_no) / denominator
        rows.append({'example': example, 'raw': completion, 'parsed': parsed, 'grade': grade(example, parsed), 'pNoAnswer': p_no_answer, 'latencyMs': latencies[-1]})
    metrics = summarize(rows)
    metrics['latencyMs'] = {'p50': percentile(latencies, 50), 'p95': percentile(latencies, 95), 'mean': round(sum(latencies) / len(latencies), 1) if latencies else None}
    p_no = [row['pNoAnswer'] for row in rows if row['pNoAnswer'] is not None]
    if p_no:
        negatives = [row['pNoAnswer'] for row in rows if row['pNoAnswer'] is not None and row['example']['label'] == 0]
        positives = [row['pNoAnswer'] for row in rows if row['pNoAnswer'] is not None and row['example']['label'] == 1]
        brier = sum((row['pNoAnswer'] - (1 - row['example']['label'])) ** 2 for row in rows if row['pNoAnswer'] is not None) / len(p_no)
        metrics['calibration'] = {
            'meanPNoAnswerOnRefuse': round(sum(negatives) / len(negatives), 3) if negatives else None,
            'meanPNoAnswerOnAnswer': round(sum(positives) / len(positives), 3) if positives else None,
            'brier': round(brier, 4),
        }
    return rows, metrics


def ollama_eval(examples, model_name, url, limit=0):
    subset = examples[:limit] if limit and limit > 0 else examples
    rows, latencies = [], []
    for example in subset:
        body = json.dumps({
            'model': model_name,
            'stream': False,
            'options': {'temperature': 0, 'num_predict': 96},
            'messages': [{'role': 'user', 'content': example['prompt']}],
        }).encode('utf-8')
        request = urllib.request.Request(f'{url.rstrip("/")}/api/chat', data=body, headers={'Content-Type': 'application/json'})
        started = time.perf_counter()
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                payload = json.loads(response.read().decode('utf-8'))
            raw = str((payload.get('message') or {}).get('content', '')).strip()
        except Exception as error:  # noqa: BLE001 — baseline не должен ронять замер
            return None, None, f'{type(error).__name__}: {error}'
        latencies.append((time.perf_counter() - started) * 1000)
        parsed = parse_reply(raw)
        rows.append({'example': example, 'raw': raw, 'parsed': parsed, 'grade': grade(example, parsed)})
    metrics = summarize(rows)
    metrics['latencyMs'] = {'p50': percentile(latencies, 50), 'p95': percentile(latencies, 95), 'mean': round(sum(latencies) / len(latencies), 1) if latencies else None}
    return rows, metrics, None


def balanced_accuracy(metrics):
    return (metrics.get('answerRecall', 0) + metrics.get('noAnswerRecall', 0)) / 2


def main():
    args = parse_args()
    os.makedirs(args.adapter_dir, exist_ok=True)
    random.seed(args.seed)
    torch.manual_seed(args.seed)
    device = choose_device(args.device)
    dtype = choose_dtype(args.dtype, device)
    train_rows = load_jsonl(os.path.join(args.data_dir, 'train.jsonl'))
    eval_rows = load_jsonl(os.path.join(args.data_dir, 'eval.jsonl'))
    if args.pos_repeat > 1:
        positives = [row for row in train_rows if row['label'] == 1]
        train_rows = train_rows + positives * (args.pos_repeat - 1)
    print(f'device={device} dtype={dtype} train={len(train_rows)} eval={len(eval_rows)}', flush=True)

    results = {'task': '087', 'config': vars(args), 'device': device, 'dtype': str(dtype), 'train': len(train_rows), 'eval': len(eval_rows)}
    print(f'loading tokenizer/model from {args.model_dir}', flush=True)
    tokenizer = AutoTokenizer.from_pretrained(args.model_dir, local_files_only=True)
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    model = AutoModelForCausalLM.from_pretrained(args.model_dir, dtype=dtype, local_files_only=True, low_cpu_mem_usage=True)
    model.to(device)
    if args.load_adapter:
        from peft import PeftModel
        model = PeftModel.from_pretrained(model, args.adapter_dir)
        model.to(device)
        print(f'адаптер загружен: {args.adapter_dir}', flush=True)
    answer_id, no_answer_id = first_token_ids(tokenizer)
    started = time.time()

    base_rows, base_metrics = None, None
    if not args.skip_base_eval and not args.load_adapter:
        print('eval base...', flush=True)
        base_rows, base_metrics = eval_model(model, tokenizer, eval_rows, device, args.max_new_tokens, answer_id, no_answer_id, args.eval_limit)
        results['base'] = base_metrics
        print('base:', json.dumps(base_metrics, ensure_ascii=False), flush=True)

    train_seconds = 0.0
    best_epoch = 0
    if not args.skip_train and not args.load_adapter:
        lora = LoraConfig(
            r=args.rank,
            lora_alpha=args.lora_alpha,
            lora_dropout=args.lora_dropout,
            target_modules=['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'],
            task_type='CAUSAL_LM',
            bias='none',
        )
        model = get_peft_model(model, lora)
        model.print_trainable_parameters()
        trainable = [param for param in model.parameters() if param.requires_grad]
        optimizer = torch.optim.AdamW(trainable, lr=args.lr, weight_decay=0.0)
        prepared = [prepare_example(tokenizer, row, args.max_len) for row in train_rows]
        dev_rows = eval_rows[: args.dev_limit] if args.dev_limit > 0 else eval_rows
        best = {'score': -1.0, 'state': None, 'epoch': 0}
        train_started = time.time()
        steps_per_epoch = math.ceil(len(prepared) / (args.batch_size * args.grad_accum))
        for epoch in range(1, args.epochs + 1):
            model.train()
            order = list(range(len(prepared)))
            random.Random(args.seed + epoch).shuffle(order)
            optimizer.zero_grad()
            running, count, step = 0.0, 0, 0
            for start in range(0, len(order), args.batch_size):
                batch = [prepared[index] for index in order[start:start + args.batch_size]]
                tensors = collate(batch, tokenizer.pad_token_id)
                tensors = {name: value.to(device) for name, value in tensors.items()}
                output = model(**tensors)
                loss = output.loss / args.grad_accum
                loss.backward()
                running += float(loss.item())
                count += 1
                step += 1
                if step % 20 == 0:
                    print(f'  epoch {epoch} step {step} loss~{running / count:.4f} elapsed={time.time() - train_started:.0f}s', flush=True)
                    if device == 'mps':
                        torch.mps.empty_cache()
                if step % args.grad_accum == 0:
                    torch.nn.utils.clip_grad_norm_(trainable, 1.0)
                    optimizer.step()
                    optimizer.zero_grad()
            optimizer.step()
            optimizer.zero_grad()
            epoch_loss = running / max(1, count)
            print(f'epoch {epoch}/{args.epochs} loss={epoch_loss:.4f} ({steps_per_epoch} steps)', flush=True)
            _, dev_metrics = eval_model(model, tokenizer, dev_rows, device, args.max_new_tokens, answer_id, no_answer_id, args.dev_limit)
            score = balanced_accuracy(dev_metrics)
            print(f'dev epoch {epoch}: balanced_acc={score:.3f} answerRecall={dev_metrics["answerRecall"]} falseAnswerRate={dev_metrics["falseAnswerRate"]}', flush=True)
            if score > best['score']:
                best = {'score': score, 'state': {name: param.detach().cpu().clone() for name, param in model.named_parameters() if param.requires_grad}, 'epoch': epoch}
            elif epoch - best['epoch'] >= args.patience:
                print(f'early stop: нет улучшения {args.patience} эпох', flush=True)
                break
        train_seconds = time.time() - train_started
        if best['state'] is not None:
            with torch.no_grad():
                for name, param in model.named_parameters():
                    if param.requires_grad and name in best['state']:
                        param.copy_(best['state'][name].to(param.device))
        best_epoch = best['epoch']
        model.save_pretrained(args.adapter_dir)
        results['trainSeconds'] = round(train_seconds, 1)
        results['bestEpoch'] = best_epoch
        results['finalLoss'] = round(epoch_loss, 4)
        print(f'адаптер сохранён: {args.adapter_dir}', flush=True)

    if not args.skip_train or args.load_adapter:
        print('eval adapter...', flush=True)
        adapter_rows, adapter_metrics = eval_model(model, tokenizer, eval_rows, device, args.max_new_tokens, answer_id, no_answer_id, args.eval_limit)
        results['adapter'] = adapter_metrics
        if args.details:
            results['details'] = [
                {
                    'source': row['example'].get('source'),
                    'label': row['example']['label'],
                    'grade': row['grade'],
                    'query': row['example'].get('query'),
                    'candidateId': row['example'].get('candidateId'),
                    'raw': row['raw'][:200],
                    'latencyMs': round(row['latencyMs'], 1),
                }
                for row in adapter_rows
            ]
        print('adapter:', json.dumps(adapter_metrics, ensure_ascii=False), flush=True)
        results['evalTotalSeconds'] = round(time.time() - started, 1)

    if not args.no_ollama:
        print(f'eval ollama {args.ollama_model}...', flush=True)
        _, ollama_metrics, ollama_error = ollama_eval(eval_rows, args.ollama_model, args.ollama_url, args.eval_limit)
        if ollama_metrics is not None:
            results['ollama'] = {'model': args.ollama_model, **ollama_metrics}
            print('ollama:', json.dumps(ollama_metrics, ensure_ascii=False), flush=True)
        else:
            results['ollama'] = {'model': args.ollama_model, 'error': ollama_error}
            print('ollama error:', ollama_error, flush=True)

    try:
        import resource
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        # macOS отдаёт байты, Linux — килобайты
        results['peakRssMb'] = round(peak / (1024 * 1024 if sys.platform == 'darwin' else 1024), 1)
    except Exception:  # noqa: BLE001
        results['peakRssMb'] = None
    try:
        model_bytes = sum(os.path.getsize(os.path.join(args.model_dir, name)) for name in os.listdir(args.model_dir) if os.path.isfile(os.path.join(args.model_dir, name)))
        results['modelDiskMb'] = round(model_bytes / (1024 * 1024), 1)
    except Exception:  # noqa: BLE001
        results['modelDiskMb'] = None
    try:
        adapter_bytes = sum(os.path.getsize(os.path.join(args.adapter_dir, name)) for name in os.listdir(args.adapter_dir))
        results['adapterDiskMb'] = round(adapter_bytes / (1024 * 1024), 2)
    except Exception:  # noqa: BLE001
        results['adapterDiskMb'] = None

    if args.report:
        with open(args.report, 'w', encoding='utf-8') as handle:
            json.dump(results, handle, ensure_ascii=False, indent=2)
        print(f'отчёт: {args.report}', flush=True)
    print(json.dumps({key: results.get(key) for key in ['base', 'adapter', 'ollama', 'trainSeconds', 'bestEpoch', 'peakRssMb', 'modelDiskMb', 'adapterDiskMb']}, ensure_ascii=False, indent=2), flush=True)


if __name__ == '__main__':
    main()
