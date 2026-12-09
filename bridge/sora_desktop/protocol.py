"""Deprecated compatibility shim for the SoraDesk bridge.

The protocol core now lives in :mod:`sora_agent.protocol`. This module remains
as a re-export for external imports and is removed when the v1 shim is retired.
"""

from __future__ import annotations

from sora_agent.protocol import *
