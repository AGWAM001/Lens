# `lens-py`

Typed Python client (`lens_client`) for the [Lens](https://github.com/Divinity-Labs/Lens) Stellar price indexer API. Uses only the Python standard library (Python 3.9+) and parses all numeric prices and volumes as `decimal.Decimal`.

## Install

Install directly from a local checkout of the repository:

```bash
pip install ./clients/python
```

For local development (editable install):

```bash
pip install -e ./clients/python
```

## Usage

```python
from lens_client import LensAPIError, LensClient

client = LensClient("http://localhost:3002", network="testnet")

try:
    quote = client.get_price("XLM", "USDC")
except LensAPIError as err:
    raise SystemExit(f"Lens API error {err.status_code}: {err.message}")

if quote is not None:
    print(f"{quote.pair_key}: {quote.price} (best route: {quote.best_route})")
```

## Tests

The test suite runs against a local `http.server` stub and requires no external services or third-party dependencies:

```bash
cd clients/python
python -m unittest discover
```
