from pathlib import Path
from importlib.metadata import version
import river

assert version("river") == "0.1.0"
assert river.NAME == Path("tests/fixture.txt").read_text().strip()
assert ".whl/" in river.__file__
