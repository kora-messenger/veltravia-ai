# Veltravia AI engine

The Python half of Veltravia's hybrid architecture. It owns AI reasoning and orchestration:
task decomposition, agent selection, delegation, context preparation, model calls,
verification and synthesis. It owns no identity, authorization, billing or persistence: the
TypeScript platform calls it, and is the only authority on who may ask and what may be spent.

## Layout

```
src/veltravia_engine/
  contracts.py    the v1 wire contract (pydantic), validated both ways
  registry.py     the agent registry: eight specialists plus the primary agent
  providers.py    model providers behind one interface, capability-aware selection
  orchestrator.py the primary agent: plan, delegate, verify, synthesise
  app.py          FastAPI: /health, /v1/contract, /v1/orchestrate, /v1/cancel/:id
tests/            pytest: contract, registry, orchestrator, boundary behaviour
```

## Run

```bash
pip install -e ".[dev]"
python -m pytest -q
python -m ruff check src tests && python -m mypy
VELTRAVIA_ENGINE_TOKEN=dev-token PYTHONPATH=src python -m uvicorn veltravia_engine.app:app --port 8791
```

## Configuration

| Variable                                    | Meaning                                                                           |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| `VELTRAVIA_ENGINE_TOKEN`                    | Shared token every call must present. Unset means the service refuses every call. |
| `VELTRAVIA_ENGINE_OFFLINE`                  | `1` (default) uses the deterministic offline provider and no network.             |
| `VELTRAVIA_ENGINE_PROVIDER_BASE_URL`        | OpenAI-compatible base URL; required with a key to leave offline mode.            |
| `VELTRAVIA_ENGINE_PROVIDER_KEY`             | Provider key. Never committed, never logged.                                      |
| `VELTRAVIA_ENGINE_PROVIDER_TIMEOUT_SECONDS` | Per-call timeout.                                                                 |

## Honest limits

The offline provider does not reason: it returns a labelled, deterministic completion, and the
platform reports those results as unverified. Decomposition is template-based. Verification is
structural, not a correctness proof. Delegation is one level deep. The service is not deployed
for the live site yet; CI lints, type-checks and tests it, and the platform's boundary test
starts it locally.
