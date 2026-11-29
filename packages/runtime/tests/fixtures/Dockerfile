FROM fastharness-runner:verification
COPY container-codex.mjs /opt/fastharness/fixture.mjs
RUN rm /usr/local/bin/codex && ln -s /opt/fastharness/fixture.mjs /usr/local/bin/codex && chmod 755 /opt/fastharness/fixture.mjs
