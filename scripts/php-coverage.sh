#!/bin/sh
# Runs inside the container of a coverage run of the scenarios (run.sh): which
# lines of the PHP under fpp's scripts/ they ran, as run-web.sh --www-coverage
# records it for the web suite (www/ is left to that suite's numbers).
#
#   php-coverage.sh start TREE     every PHP command records what it runs
#   php-coverage.sh collect TREE   puts that in /artifacts/coverage/www/raw/php,
#                                  for scripts/www-coverage-report.py
#
# The records are written into the tree: a command in the fppinit sandbox sees
# that, at /opt/fpp, and the image's own files, but not /artifacts or /tests.
set -e
TREE="$2"
RAW=.fpp-tests-php-coverage
case "$1" in
start)
    mkdir -p "$TREE/$RAW"
    chmod 777 "$TREE/$RAW"
    cp /tests/scripts/www-coverage-prepend.php /usr/local/share/fpp-tests-prepend.php
    for d in /etc/php/*/cli/conf.d; do
        cat > "$d/99-fpp-tests-php-coverage.ini" << EOF
extension=pcov.so
pcov.enabled=1
pcov.directory=/
pcov.exclude="~^(?!($TREE|/opt/fpp)/scripts/)~"
auto_prepend_file=/usr/local/share/fpp-tests-prepend.php
opcache.enable_cli=0
fpp_tests.tree=$TREE
fpp_tests.raw=$RAW
EOF
    done
    ;;
collect)
    mkdir -p /artifacts/coverage/www/raw/php
    find "$TREE/$RAW" -name '*.json' -exec cp {} /artifacts/coverage/www/raw/php/ \;
    ;;
*) echo "usage: $0 start|collect TREE" >&2; exit 2 ;;
esac
