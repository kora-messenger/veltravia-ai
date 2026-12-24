"""Veltravia AI multi-agent orchestration engine.

The Python half of the hybrid architecture. It owns AI reasoning and orchestration:
task decomposition, agent selection, delegation, context preparation, verification and
synthesis. It owns no authorization, ownership, billing or persistence: those stay in
TypeScript, which is the only caller and the only authority.
"""

from .contracts import CONTRACT_VERSION, AgentRequest, AgentResponse
from .orchestrator import Orchestrator
from .registry import AGENT_REGISTRY, AgentRegistry

__all__ = [
    "AGENT_REGISTRY",
    "AgentRegistry",
    "AgentRequest",
    "AgentResponse",
    "CONTRACT_VERSION",
    "Orchestrator",
]
