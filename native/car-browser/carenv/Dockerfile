# The head unit as far as an app sees it: Ubuntu 18.04's glibc 2.27 (the MGU's), the loader at /lib (no /lib64 on the
# car), iproute2 only to shape this container's own link like the car's LTE.
FROM ubuntu:18.04
RUN apt-get update && apt-get install -y --no-install-recommends iproute2 && rm -rf /var/lib/apt/lists/* \
 && ln -sf /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2
COPY entry.sh /entry.sh
ENTRYPOINT ["/bin/sh", "/entry.sh"]
