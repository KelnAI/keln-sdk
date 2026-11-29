"""The rules the package must keep, whatever else changes."""

from __future__ import annotations

import importlib.metadata
import tomllib
from pathlib import Path

from packaging.requirements import Requirement

import keln

ROOT = Path(__file__).resolve().parent.parent
PROJECT = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
TEXT_FILES = [p for p in ROOT.rglob("*") if p.suffix in (".py", ".md", ".toml") and ".venv" not in p.parts]


def test_the_registries_accept_an_upload():
    assert "Private :: Do Not Upload" not in PROJECT["classifiers"]


def test_httpx2_and_websockets_are_the_only_runtime_dependencies():
    assert sorted(d.split(">")[0].split("<")[0] for d in PROJECT["dependencies"]) == ["httpx2", "websockets"]


def test_the_distribution_is_keln_sdk_on_python_3_11_and_up():
    assert PROJECT["name"] == "keln-sdk"
    assert PROJECT["requires-python"] == ">=3.11"
    assert importlib.metadata.version("keln-sdk") == keln.__version__


def test_the_package_links_its_public_repository():
    assert PROJECT["urls"]["Repository"] == "https://github.com/KelnAI/keln-sdk"


def test_the_package_ships_its_types_and_licence():
    assert (ROOT / "src/keln/py.typed").exists()
    assert "Apache License" in (ROOT / "LICENSE").read_text()
    assert PROJECT["license"] == "Apache-2.0"


# Apache-2.0 section 4: adapted code keeps a notice. Each file with adapted code says so in its first line, exactly
# this; a generated file says so on its second, under the line that says it is generated.
CREDIT = "# Portions adapted from openai-python (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE."
ADAPTED = [
    "src/keln/_shared.py",
    "src/keln/_errors.py",
    "src/keln/_models.py",
    "src/keln/_files.py",
    "src/keln/_async/streaming.py",
    "tests/test_api_retry_rules.py",
]
GENERATED_ADAPTED = ["src/keln/_sync/streaming.py"]
PYTHON_FILES = [
    p for p in ROOT.rglob("*.py") if not {".venv", ".mypy_cache", ".pytest_cache", ".ruff_cache"} & set(p.parts)
]


def test_every_adapted_file_starts_with_the_credit_line_and_the_notice_names_the_source():
    notice = (ROOT / "NOTICE").read_text()
    assert "openai-python (https://github.com/openai/openai-python)" in notice
    assert "Copyright 2026 OpenAI" in notice and "Apache License, Version 2.0" in notice
    assert "NOTICE" in PROJECT["license-files"]
    for name in ADAPTED:
        assert (ROOT / name).read_text().splitlines()[0] == CREDIT, name
    for name in GENERATED_ADAPTED:
        assert (ROOT / name).read_text().splitlines()[1] == CREDIT, name
    credited = {p.relative_to(ROOT).as_posix() for p in PYTHON_FILES if CREDIT in p.read_text().splitlines()}
    assert credited == {*ADAPTED, *GENERATED_ADAPTED}, "a credit line belongs on the adapted files and nowhere else"


def test_websockets_starts_at_the_first_release_that_keeps_the_key_on_a_redirect():
    """websockets strips `Authorization` from an upgrade it redirects to another host from 16.1 on, so the package
    requires at least that version."""
    (requirement,) = [Requirement(d) for d in PROJECT["dependencies"] if d.startswith("websockets")]
    assert "16.1" in requirement.specifier
    assert not any(version in requirement.specifier for version in ("15.0", "15.0.1", "16.0"))


def test_the_prose_has_no_em_dashes():
    for path in TEXT_FILES:
        assert chr(0x2014) not in path.read_text(), path


def test_everything_exported_exists():
    for name in keln.__all__:
        assert getattr(keln, name) is not None


# What the wheel and the sdist carry (pyproject: the package, its papers). The tests and the dev scripts stay in the
# repository.
def test_the_sdist_carries_the_package_and_its_papers_only():
    sdist = tomllib.loads((ROOT / "pyproject.toml").read_text())["tool"]["hatch"]["build"]["targets"]["sdist"]
    papers = ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE", "pyproject.toml"]
    assert sorted(sdist["include"]) == sorted(["src", *papers])


def test_the_changelog_starts_with_this_version():
    first = next(line for line in (ROOT / "CHANGELOG.md").read_text().splitlines() if line.startswith("## "))
    assert first.split()[1] == keln.__version__, first
