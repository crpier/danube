from pathlib import Path
from river import hello

expected = Path("tests/fixture.txt").read_text().strip()
assert hello() == f"Hello from {expected}!"
