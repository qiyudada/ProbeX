"""Platform backends: one module per platform that can actually enumerate the bus.

Each exposes ``collect_tree(...)`` returning a :class:`~src.usb.model.UsbTree`. They
differ in how much they can see and are expected to say so through
``UsbTree.detail_level`` rather than to fill the gaps with plausible-looking values.
"""

from __future__ import annotations
