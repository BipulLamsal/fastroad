#!/bin/sh
# Builds paper.html and paper.pdf from paper.md.
cd "$(dirname "$0")"
pandoc paper.md -s --embed-resources --css style.css -o paper.html
chromium --headless --disable-gpu --no-pdf-header-footer --print-to-pdf=paper.pdf "file://$PWD/paper.html" 2>/dev/null
ls -la paper.pdf
