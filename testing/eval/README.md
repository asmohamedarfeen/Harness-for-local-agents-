# Sovereign Offline OCR & RAG Evaluation Harness

Deterministic, zero-egress evaluation harness using **pure Python stdlib** and 100% synthetic MRPL-style fixtures (`fixtures/synthetic_mrpl_eval.json`). Zero confidential plant data and zero network calls (`external_calls == 0`).

## Run

```bash
python testing/eval/golden_ocr_eval.py --mode offline
```

Exit code is `0` iff all quality thresholds pass, and `1` otherwise.

## Output Metrics

| Metric | Threshold | Description |
| :--- | :---: | :--- |
| `cer` | `<= 0.05` | Character Error Rate across fixture pages |
| `wer` | `<= 0.10` | Word Error Rate across fixture pages |
| `tag_recall` | `>= 0.95` | 2–5 letter equipment tag recall (e.g. `HCVAA-101`, `TICVS-204B`) |
| `tag_precision` | `>= 0.95` | Equipment tag precision |
| `table_header_retention` | `>= 1.00` | Fraction of split table chunks preserving the Markdown header row |
| `recall_at_5` | `>= 0.95` | Hybrid RAG Recall@5 over answerable queries |
| `abstention_accuracy` | `>= 1.00` | Fraction of unanswerable queries flagged `low_confidence=True` |
| `escalation_rate` | informational | Fraction of fixture pages triggering VLM escalation |
| `external_calls` | `== 0` | Guaranteed zero egress |

## Custom Fixtures

Pass `--fixtures /path/to/your_local_eval.json` to benchmark real approved samples on an air-gapped machine without committing them to Git.
