#!/bin/sh
# Copy the component library from the extension (the source of truth) to the website.
set -e
cd "$(dirname "$0")/.."
cp extension/components/ui.css extension/components/ui.js website/components/
cp extension/icon128.png website/icon.png
echo "Synced components to website/"
