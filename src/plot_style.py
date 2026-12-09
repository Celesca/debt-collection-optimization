"""Shared Clear Sans publication Matplotlib styling for Phase I & Phase II figures."""
from __future__ import annotations

import pathlib
import matplotlib.pyplot as plt
import matplotlib.font_manager as fm

CLEAR_SANS_DIR = pathlib.Path("/usr/share/fonts/truetype/clear-sans")

# Cohesive Okabe-Ito / Slate Navy palette aligned with LaTeX docaccent
PALETTE = {
    "navy": "#1E3A8A",
    "blue": "#2563EB",
    "teal": "#0D9488",
    "amber": "#D97706",
    "crimson": "#DC2626",
    "violet": "#7C3AED",
    "slate": "#64748B",
    "light_blue": "#93C5FD",
    "dark": "#0F172A",
    "grid": "#CBD5E1",
}


def apply_clear_sans_style():
    """Register system Clear Sans fonts and apply cohesive publication styling."""
    if CLEAR_SANS_DIR.exists():
        for font_file in sorted(CLEAR_SANS_DIR.glob("*.ttf")):
            try:
                fm.fontManager.addfont(str(font_file))
            except Exception:
                pass

    plt.rcParams.update({
        "font.family": "sans-serif",
        "font.sans-serif": ["Clear Sans", "DejaVu Sans", "Liberation Sans"],
        "mathtext.fontset": "dejavusans",
        "font.size": 9.5,
        "axes.titlesize": 10.5,
        "axes.titleweight": "bold",
        "axes.titlepad": 8.0,
        "axes.labelsize": 9.5,
        "axes.labelcolor": "#1E293B",
        "axes.edgecolor": "#475569",
        "axes.linewidth": 0.85,
        "axes.facecolor": "#FAFBFD",
        "axes.axisbelow": True,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.grid": True,
        "grid.color": "#CBD5E1",
        "grid.linestyle": ":",
        "grid.linewidth": 0.7,
        "grid.alpha": 0.65,
        "xtick.color": "#334155",
        "ytick.color": "#334155",
        "xtick.labelsize": 8.8,
        "ytick.labelsize": 8.8,
        "legend.frameon": True,
        "legend.facecolor": "white",
        "legend.edgecolor": "#E2E8F0",
        "legend.framealpha": 0.92,
        "legend.fontsize": 8.2,
        "figure.facecolor": "white",
        "savefig.dpi": 260,
        "savefig.bbox": "tight",
        "savefig.pad_inches": 0.08,
    })
