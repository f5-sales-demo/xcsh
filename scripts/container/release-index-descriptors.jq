def sha256: type == "string" and test("^sha256:[0-9a-f]{64}$");
def linux_image: .platform.os == "linux" and (.platform.architecture == "amd64" or .platform.architecture == "arm64");
def attests_to($digest):
  .platform.os == "unknown" and .platform.architecture == "unknown"
  and .annotations["vnd.docker.reference.type"] == "attestation-manifest"
  and .annotations["vnd.docker.reference.digest"] == $digest;

.manifests as $manifests |
[
  $manifests[] | select(linux_image) |
  .digest as $digest |
  {
    architecture: .platform.architecture,
    digest: $digest,
    attestations: [$manifests[] | select(attests_to($digest)) | .digest] | sort
  }
] | sort_by(.architecture) as $images |
if ($manifests | all(.[]; .digest | sha256)) and
   ($manifests | map(.digest) | length == (unique | length)) and
   ($images | length > 0 and length == (unique_by(.architecture) | length)) and
   ($images | all(.[]; .attestations | length > 0)) and
   ([$images[] | 1 + (.attestations | length)] | add) == ($manifests | length)
then $images
else error("Unexpected image index platforms or attestation bindings")
end
