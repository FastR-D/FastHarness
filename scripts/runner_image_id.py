"""Pin the saved OCI manifest, across Docker image-store implementations."""
import hashlib
import json
import re
import sys
import tarfile


def image_reference(path, tested_id):
    with tarfile.open(path) as archive:
        def blob(digest):
            if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
                raise ValueError("Invalid image digest")
            member = archive.getmember("blobs/sha256/" + digest[7:])
            if member.size > 1024 * 1024:
                raise ValueError("Oversized image metadata")
            data = archive.extractfile(member).read()
            if "sha256:" + hashlib.sha256(data).hexdigest() != digest:
                raise ValueError("Image metadata digest mismatch")
            return json.loads(data)

        index = json.load(archive.extractfile("index.json"))
        manifests = index["manifests"]
        if len(manifests) != 1:
            raise ValueError("Release must contain exactly one runner manifest")
        digest = manifests[0]["digest"]
        manifest = blob(digest)
        config = manifest["config"]["digest"]
        blob(config)
        if tested_id not in (digest, config):
            raise ValueError("Saved runner differs from the tested image")
        return "fastharness-runner@" + digest


if __name__ == "__main__":
    print(image_reference(sys.argv[1], sys.argv[2]))
