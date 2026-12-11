# The runner image. It's GitHub's official runner image, which runs as the `runner` user in
# /home/runner. The container starts with a one-job JIT config in RUNNER_JIT_CONFIG, takes one job
# and exits, which stops the container. The version is pinned: bump it when GitHub releases a new
# runner, since GitHub stops sending jobs to old versions.
FROM ghcr.io/actions/actions-runner:2.338.2

CMD ["/bin/sh", "-c", "exec ./run.sh --jitconfig \"$RUNNER_JIT_CONFIG\""]
