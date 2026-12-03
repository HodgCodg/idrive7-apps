#!/usr/bin/env python3
"""measure.py <label> <seconds> : memory and CPU of the app in the car container (app-exec.js), once a second.

Per process (Node, cbplayer, cbweb, Chrome): peak and mean of resident + swapped KB, and CPU in cores over the run.
For the container: peak and current memory charged (cgroup, which includes the RAM /tmp).
Prints one JSON line; with CARENV_LOG appends it there too."""
import json, os, subprocess, sys, time

NAME = 'carenv-app'
label, secs = sys.argv[1], float(sys.argv[2])
cid = subprocess.run(['docker', 'inspect', '-f', '{{.Id}}', NAME], capture_output=True, text=True).stdout.strip()
if not cid:
    sys.exit('the car container is not running')
cg = next((p for p in ('/sys/fs/cgroup/system.slice/docker-%s.scope' % cid, '/sys/fs/cgroup/docker/%s' % cid) if os.path.isdir(p)), None)
HZ = os.sysconf('SC_CLK_TCK')


def procs():
    out = {}
    for pid in open(os.path.join(cg, 'cgroup.procs')).read().split():
        try:
            st = open('/proc/%s/status' % pid).read()
            stat = open('/proc/%s/stat' % pid).read()
            cmd = open('/proc/%s/cmdline' % pid, 'rb').read().split(b'\0')
        except OSError:
            continue
        kb = sum(int(l.split()[1]) for l in st.splitlines() if l.startswith(('VmRSS:', 'VmSwap:')))
        f = stat[stat.rindex(')') + 2:].split()
        ticks = int(f[11]) + int(f[12])
        # the program, not the emulated CPU's runner (qemu) nor a wrapper
        names = [os.path.basename(c.decode(errors='replace')) for c in cmd if c and not c.startswith(b'-')]
        names = [n for n in names if n not in ('qemu', 'Denverton-v2', 'sh', 'env')]
        name = names[0] if names else '?'
        if name == 'node':
            name = 'node(app)'
        out[pid] = (name, kb, ticks)
    return out


def cgread(f):
    try:
        return int(open(os.path.join(cg, f)).read().split()[0])
    except (OSError, ValueError):
        return None


first = procs()
t0 = time.time()
samples = {}
cg_peak = 0
while time.time() - t0 < secs:
    cg_peak = max(cg_peak, cgread('memory.current') or 0)
    for pid, (name, kb, ticks) in procs().items():
        s = samples.setdefault((pid, name), {'kb': [], 't0': first.get(pid, (name, 0, ticks))[2], 't1': ticks})
        s['kb'].append(kb)
        s['t1'] = ticks
    time.sleep(1)
wall = time.time() - t0
by = {}
for (pid, name), s in samples.items():
    b = by.setdefault(name, {'peakMB': 0, 'meanMB': 0, 'cores': 0, 'n': 0})
    b['peakMB'] = max(b['peakMB'], round(max(s['kb']) / 1024, 1))
    b['meanMB'] = round(b['meanMB'] + sum(s['kb']) / len(s['kb']) / 1024, 1)
    b['cores'] = round(b['cores'] + (s['t1'] - s['t0']) / HZ / wall, 3)
    b['n'] += 1
res = {'label': label, 'seconds': round(wall), 'when': time.strftime('%Y-%m-%dT%H:%M:%S'), 'cpu': os.environ.get('CARENV_CPU', 'native'),
       'procs': by, 'containerMB': {'now': round((cgread('memory.current') or 0) / 1048576, 1), 'peak': round(cg_peak / 1048576, 1),
                                    'swapNow': round((cgread('memory.swap.current') or 0) / 1048576, 1)}}
line = json.dumps(res)
print(line)
if os.environ.get('CARENV_LOG'):
    open(os.environ['CARENV_LOG'], 'a').write(line + '\n')
