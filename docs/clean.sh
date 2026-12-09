#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
rm -f *.aux *.log *.out *.toc *.bbl *.blg *.synctex.gz final_report.pdf _page*.png _check_*.png
echo "Cleaned LaTeX build artifacts in docs/"
