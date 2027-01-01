import os
from pathlib import Path
from typing import Any

import boto3
import pytest
from botocore.config import Config

from object_uploads import ObjectInfo, ObjectStart, UploadLink
from object_uploads.memory import MemoryStore, memory_store
from object_uploads.s3 import s3_store
from object_uploads.testing import CONFORMANCE_CASES, ConformanceCase, run_conformance, run_conformance_case

ROOT = Path(__file__).parents[3]
each_case = pytest.mark.parametrize("case", CONFORMANCE_CASES, ids=lambda case: case["name"])


class Clock:
    def __init__(self) -> None:
        self.time = 1000.0

    def now(self) -> float:
        return self.time

    def sleep(self, seconds: float) -> None:
        self.time += seconds


def test_the_shipped_files_equal_the_shared_ones() -> None:
    package = Path(__file__).parents[1]
    assert (package / "src/object_uploads/cases.json").read_bytes() == (ROOT / "conformance/cases.json").read_bytes()
    assert (package / "LICENSE").read_bytes() == (ROOT / "LICENSE").read_bytes()


@each_case
def test_memory_store(case: ConformanceCase) -> None:
    clock = Clock()
    store = memory_store(now=clock.now)
    run_conformance_case(case, store=store, send=store.send, sleep=clock.sleep)
    assert not store._objects


@pytest.mark.skipif("OBJECT_UPLOADS_TEST_BUCKET" not in os.environ, reason="no test bucket is set")
@each_case
def test_real_bucket(case: ConformanceCase) -> None:
    endpoint = os.environ.get("OBJECT_UPLOADS_TEST_ENDPOINT")
    config = Config(signature_version="s3v4", s3={"addressing_style": "path"} if endpoint else None)
    client = boto3.client("s3", endpoint_url=endpoint, config=config)
    run_conformance_case(case, store=s3_store(client=client, bucket=os.environ["OBJECT_UPLOADS_TEST_BUCKET"]))


class Replaces(MemoryStore):
    def send(self, url: str, **request: Any) -> Any:
        link = self._links.get(url)
        if request["method"] == "PUT" and link is not None:
            self._objects.pop(link.key, None)
        return super().send(url, **request)


class IgnoresMaxBytes(MemoryStore):
    def read(self, key: str, *, max_bytes: int) -> ObjectStart | None:
        return super().read(key, max_bytes=10**9)


class LosesType(MemoryStore):
    def head(self, key: str) -> ObjectInfo | None:
        info = super().head(key)
        return info and ObjectInfo(type=None, bytes=info.bytes)


class KeepsFiles(MemoryStore):
    def delete(self, key: str) -> None:
        pass


class LeaksItsError(MemoryStore):
    def presign_put(self, key: str, **options: Any) -> UploadLink:
        raise RuntimeError(key)


class DropsEncoding(MemoryStore):
    def send(self, url: str, **request: Any) -> Any:
        request["headers"] = {name: value for name, value in request["headers"].items() if name != "Content-Encoding"}
        return super().send(url, **request)


def test_the_runner_does_not_delete_keys_that_it_stored_nothing_at() -> None:
    deleted = []

    class Recording(MemoryStore):
        def delete(self, key: str) -> None:
            deleted.append(key)

    (case,) = [case for case in CONFORMANCE_CASES if case["name"] == "uploads: a key outside the prefix is not found"]
    store = Recording(now=lambda: 0)
    run_conformance_case(case, store=store, send=store.send)
    assert not deleted


@pytest.mark.parametrize("broken", [Replaces, IgnoresMaxBytes, LosesType, KeepsFiles, LeaksItsError, DropsEncoding])
def test_the_runner_finds_a_broken_store(broken: type[MemoryStore]) -> None:
    clock = Clock()
    store = broken(now=clock.now)
    with pytest.raises(AssertionError):
        run_conformance(store=store, send=store.send, sleep=clock.sleep)
