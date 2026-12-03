"""BlastRadius — know what breaks before you merge."""
from .coupling import compute_coupling, coupling_map
from .diff import DiffImpact, changed_ranges, diff_impact, to_markdown
from .engine import BlastEngine, ImpactReport, build_graph
from .evaluate import EvalResult, evaluate_all, evaluate_case
from .ir import EdgeKind, IRDocument, IREdge, IRNode, NodeKind
from .parser.python_parser import PythonParser

__version__ = "0.1.0"
__all__ = ["IRDocument", "IRNode", "IREdge", "NodeKind", "EdgeKind",
           "build_graph", "BlastEngine", "ImpactReport", "PythonParser",
           "diff_impact", "changed_ranges", "DiffImpact", "to_markdown",
           "compute_coupling", "coupling_map",
           "evaluate_all", "evaluate_case", "EvalResult"]
