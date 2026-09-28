"""Vendor the probex runtime dependencies into a directory.

Walks the real dependency graph of the top-level runtime packages (pyserial,
typer, rich, pyyaml) via importlib.metadata, maps each distribution to its
top-level importable module(s), and copies those modules — pure Python only —
into the target directory. Runs offline, using the exact versions already
installed in the active interpreter, so the resulting bundle is reproducible
and platform-independent (no .so/.pyd/.dll artifacts).

Usage: python vendor-python-deps.py <target-dir>
"""

from __future__ import annotations

import importlib.metadata as md
import importlib.util
import os
import shutil
import sys

TOP_LEVEL = ["pyserial", "typer", "rich", "pyyaml"]

SKIP_BIN = shutil.ignore_patterns(
    "__pycache__", "*.pyc", "*.pyo", "*.so", "*.pyd", "*.dylib", "*.dll"
)


def req_name(req: str) -> str:
    """Strip markers/extras/version from a requirement string -> dist name."""
    req = req.split(";", 1)[0].strip()
    for sep in ("[", ">=", "==", "<=", "~=", "!=", "<", ">", " "):
        idx = req.find(sep)
        if idx != -1:
            req = req[:idx]
    return req.strip()


def dist_for(name: str):
    try:
        return md.distribution(name)
    except md.PackageNotFoundError:
        return None


def collect_distributions() -> set[str]:
    seen: set[str] = set()

    def walk(name: str) -> None:
        dist = dist_for(name)
        if dist is None:
            return
        key = dist.metadata["Name"]
        if key in seen:
            return
        seen.add(key)
        for req in dist.requires or []:
            if "extra ==" in req:
                continue  # skip optional extras
            walk(req_name(req))

    for top in TOP_LEVEL:
        walk(top)
    return seen


def top_level_modules(dist) -> dict[str, str]:
    """Return {module_name: 'dir'|'file'} for a distribution's top-level modules."""
    result: dict[str, str] = {}
    for f in dist.files or []:
        parts = str(f).split("/")
        if len(parts) == 1 and parts[0].endswith(".py"):
            result[parts[0][:-3]] = "file"
        elif len(parts) == 2 and parts[1] == "__init__.py":
            result[parts[0]] = "dir"
    return result


def resolve(module: str):
    """Resolve a module via the interpreter's own import machinery.

    Returns ('dir'|'file', path) for a pure-Python module, or None for namespace
    packages and compiled extensions (their pure-Python fallback lives inside
    the owning package). Using find_spec instead of scanning site-packages by
    hand guarantees the versions match what `import <module>` actually loads,
    which matters when stale copies exist in system dist-packages.
    """
    try:
        spec = importlib.util.find_spec(module)
    except (ImportError, ValueError, AttributeError):
        return None
    if spec is None or spec.origin is None or spec.origin == "namespace":
        return None
    if spec.submodule_search_locations:
        pkg_dir = spec.submodule_search_locations[0]
        if os.path.isfile(os.path.join(pkg_dir, "__init__.py")):
            return "dir", pkg_dir
        return None
    if spec.origin.endswith(".py"):
        return "file", spec.origin
    return None


def main() -> int:
    target = sys.argv[1] if len(sys.argv) > 1 else None
    if not target:
        print("ERROR: missing target directory", file=sys.stderr)
        return 1

    distributions = collect_distributions()

    modules: set[str] = set()
    for dname in sorted(distributions):
        dist = dist_for(dname)
        if dist is None:
            continue
        modules.update(top_level_modules(dist))

    os.makedirs(target, exist_ok=True)
    copied: list[str] = []
    skipped_compiled: list[str] = []
    for module in sorted(modules):
        located = resolve(module)
        if located is None:
            # Compiled extension or namespace package — expected for e.g.
            # PyYAML's _yaml speedup; the pure-Python code still ships inside
            # its parent package, so this is not an error.
            skipped_compiled.append(module)
            continue
        kind, src = located
        if kind == "dir":
            dst = os.path.join(target, module)
            shutil.rmtree(dst, ignore_errors=True)
            shutil.copytree(src, dst, ignore=SKIP_BIN)
        else:
            shutil.copy2(src, os.path.join(target, module + ".py"))
        copied.append(module)

    print(f"Vendored {len(copied)} modules from {len(distributions)} distributions.")
    for module in sorted(copied):
        print(f"  {module}")
    if skipped_compiled:
        print(f"Skipped compiled/namespace modules: {', '.join(sorted(skipped_compiled))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
