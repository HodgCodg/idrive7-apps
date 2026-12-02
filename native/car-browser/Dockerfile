# Build image for programs that run on the iDrive 7 head unit: Ubuntu 18.04 has glibc 2.27, the same as the unit.
FROM ubuntu:18.04
RUN apt-get update && apt-get install -y --no-install-recommends build-essential && rm -rf /var/lib/apt/lists/*
