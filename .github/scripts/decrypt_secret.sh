#!/bin/sh

# --batch to prevent interactive command --yes to assume "yes" for questions
# The passphrase goes through stdin, because other processes can see arguments.
printf '%s' "$KEYFILE_PASSPHRASE" | gpg --quiet --batch --yes --decrypt \
--pinentry-mode loopback --passphrase-fd 0 --output keyfile.json keyfile.json.gpg
