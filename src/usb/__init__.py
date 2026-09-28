"""USB device tree: topology, descriptors and evidence-backed port roles.

The kernel already knows the whole USB picture -- which hub port a device sits on,
the raw descriptor bytes it reported, which driver bound each interface, and the
interface string the device itself supplied. This package reads that picture instead
of guessing it from device names, and hands it to the CLI, the MCP server and the
desktop device-tree page.

Layering:

``descriptors.py``
    Pure parsing of a raw descriptor blob. No IO, no platform branches.
``model.py``
    The tree dataclasses and their JSON projection.
``roles.py``
    Interface -> functional role, with the evidence that produced the label.
``compositions.py``
    Per-VID:PID interface layouts, used only when descriptors cannot decide.
``backends/``
    One module per platform that can actually enumerate the bus.
``tree.py``
    The public surface everything else imports.
"""
