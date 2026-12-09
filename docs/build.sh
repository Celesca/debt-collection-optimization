#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

TARGET="${1:-final_report}"
OUT_PDF="${2:-FINAL_REPORT.pdf}"

pdflatex -interaction=nonstopmode "${TARGET}.tex"
if grep -q '\\bibliography{' "${TARGET}.tex"; then
    bibtex "${TARGET}"
fi
pdflatex -interaction=nonstopmode "${TARGET}.tex"
pdflatex -interaction=nonstopmode "${TARGET}.tex"
cp -f "${TARGET}.pdf" "${OUT_PDF}"
echo "Built docs/${OUT_PDF}"
