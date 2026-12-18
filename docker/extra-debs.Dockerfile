# FPP_TESTS_EXTRA_DEBS: the scenario image with packages of its own installed
# over Debian's (scripts/prepare-tree.sh builds it, with that directory as
# its context) -- e.g. the newer drogon an FPP version takes from its own
# component of fpp-apt, tried before it is published.
ARG BASE=fpp-tests-env
FROM ${BASE}
COPY *.deb /tmp/extra-debs/
RUN apt-get install -y --no-install-recommends --allow-downgrades /tmp/extra-debs/*.deb \
    && rm -rf /tmp/extra-debs
