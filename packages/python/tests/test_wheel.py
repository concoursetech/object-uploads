import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

PACKAGE = Path(__file__).parents[1]

WITHOUT_BOTO3 = """
import importlib.util, sys
assert importlib.util.find_spec("boto3") is None
import object_uploads, object_uploads.s3
from object_uploads.memory import memory_store
from object_uploads.testing import run_conformance
clock = [0.0]
store = memory_store(now=lambda: clock[0])
run_conformance(store=store, send=store.send, sleep=lambda seconds: clock.__setitem__(0, clock[0] + seconds))
"""

WITH_BOTO3 = """
import sys
import object_uploads
assert not {"boto3", "botocore"} & set(sys.modules)
import boto3, botocore
from botocore.config import Config
from object_uploads.s3 import s3_store
assert boto3.__version__ == botocore.__version__ == "1.35.2"
client = boto3.client("s3", region_name="us-east-1", aws_access_key_id="a", aws_secret_access_key="b",
                      config=Config(signature_version="s3v4"))
link = s3_store(client=client, bucket="b").presign_put("a", type="image/png", bytes=5, expires_in=60)
assert "if-none-match" in link.url
"""


def run(*command: str | Path) -> None:
    done = subprocess.run(command, capture_output=True, text=True, check=False)
    assert done.returncode == 0, done.stderr


@pytest.fixture(scope="module")
def wheel(tmp_path_factory: pytest.TempPathFactory) -> Path:
    out = tmp_path_factory.mktemp("dist")
    run("uv", "build", "-q", "-o", out, PACKAGE)
    (built,) = out.glob("*.whl")
    return built


def test_the_wheel_has_what_it_needs(wheel: Path) -> None:
    names = zipfile.ZipFile(wheel).namelist()
    assert {"object_uploads/py.typed", "object_uploads/cases.json"} <= set(names)
    assert any(name.endswith("licenses/LICENSE") for name in names)
    assert all(name.startswith(("object_uploads/", "object_uploads-")) for name in names)


@pytest.mark.parametrize(
    ("extra", "others", "script"),
    [("", [], WITHOUT_BOTO3), ("[s3]", ["boto3==1.35.2", "botocore==1.35.2"], WITH_BOTO3)],
    ids=["without boto3", "with the oldest boto3"],
)
def test_the_wheel_in_a_fresh_environment(
    wheel: Path, tmp_path: Path, extra: str, others: list[str], script: str
) -> None:
    python = tmp_path / "env/bin/python"
    run("uv", "venv", "-q", "-p", sys.executable, tmp_path / "env")
    run("uv", "pip", "install", "-q", "-p", python, f"object-uploads{extra} @ {wheel.as_uri()}", *others)
    run(python, "-I", "-c", script)
