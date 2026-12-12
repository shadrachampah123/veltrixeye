"""Provision a service-scoped Generic Credential Manager entry through the bridge pipe.

Run elevated on the bridge host. The secret is hidden from the console and sent
only in memory to the installed bridge service, which calls CredWrite under its
own SCM logon identity. This program never writes the credential itself.
"""
from __future__ import annotations

import argparse
import getpass
import os

from credential_provisioning import credential_blob, delete_from_operator, provision_from_operator


def store_credential(target: str, kind: str, secret: str | None = None) -> None:
    if os.name != "nt":
        raise RuntimeError("bridge credentials can only be provisioned on the Windows bridge host")
    if not isinstance(target, str) or not target or len(target) > 256:
        raise RuntimeError("credential target is invalid")
    value = secret if secret is not None else getpass.getpass("Secret (input hidden): ")
    try:
        # Validate before sending, but write only from the service identity context.
        credential_blob(kind, value)
        provision_from_operator(target, kind, value)
    finally:
        value = ""


def main() -> None:
    parser = argparse.ArgumentParser(description="Provision a credential in the bridge service account's Credential Manager")
    parser.add_argument("target", help="Configured credential target name, not a secret")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--kind", choices=("text", "aes256"), default="text")
    operation.add_argument("--delete", action="store_true", help="delete the configured credential target")
    args = parser.parse_args()
    if args.delete:
        delete_from_operator(args.target)
        print("Service credential deleted; no credential value was displayed.")
    else:
        store_credential(args.target, args.kind)
        print("Service credential provisioned; no secret value was displayed.")


if __name__ == "__main__":
    main()
