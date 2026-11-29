import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from runner_image_id import image_reference


class RunnerImageTests(unittest.TestCase):
    def archive(self, path, *, corrupt=False, duplicate=False):
        config = b'{"architecture":"amd64","os":"linux"}'
        config_id = "sha256:" + hashlib.sha256(config).hexdigest()
        manifest = json.dumps({"config": {"digest": config_id}}).encode()
        manifest_id = "sha256:" + hashlib.sha256(manifest).hexdigest()
        index = {"manifests": [{"digest": manifest_id}] * (2 if duplicate else 1)}
        entries = {"index.json": json.dumps(index).encode(),
                   "blobs/sha256/" + config_id[7:]: config,
                   "blobs/sha256/" + manifest_id[7:]: b"{}" if corrupt else manifest}
        with tarfile.open(path, "w") as archive:
            for name, data in entries.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        return config_id, manifest_id

    def test_classic_and_containerd_ids_pin_the_same_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "image.tar"
            config, manifest = self.archive(path)
            for tested in [config, manifest]:
                self.assertEqual(image_reference(path, tested), "fastharness-runner@" + manifest)

    def test_rejects_an_archive_not_matching_the_tested_image(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "image.tar"
            self.archive(path)
            with self.assertRaisesRegex(ValueError, "differs"):
                image_reference(path, "sha256:" + "0" * 64)

    def test_rejects_corrupt_or_ambiguous_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "image.tar"
            for options in [{"corrupt": True}, {"duplicate": True}]:
                config, _ = self.archive(path, **options)
                with self.assertRaises(ValueError):
                    image_reference(path, config)
