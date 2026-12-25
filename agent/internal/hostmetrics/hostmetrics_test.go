package hostmetrics

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testProc = "testdata/proc"

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(testProc, filepath.FromSlash(name)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestCPUUsageNeedsTwoReads(t *testing.T) {
	prev, cpus, err := parseStat(fixture(t, "stat"))
	if err != nil {
		t.Fatal(err)
	}
	if cpus != 2 || prev.total() != 10000 {
		t.Fatalf("cpus=%d total=%d; guest não pode entrar no total", cpus, prev.total())
	}
	cur := prev
	cur.User += 30
	cur.System += 10
	cur.Idle += 40
	cur.IOWait += 20
	u, ok := usageBetween(prev, cur)
	if !ok || u.Used != 0.4 || u.IOWait != 0.2 {
		t.Fatalf("uso=%+v ok=%v", u, ok)
	}
	if _, ok := usageBetween(prev, prev); ok {
		t.Error("sem intervalo não há uso a informar")
	}
	if _, ok := usageBetween(cur, prev); ok {
		t.Error("contador que recomeçou não vira uso")
	}
	back := cur
	back.IOWait = prev.IOWait - 5
	if u, ok := usageBetween(prev, back); !ok || u.IOWait != 0 || u.Used < 0 || u.Used > 1 {
		t.Errorf("iowait que recuou: %+v ok=%v", u, ok)
	}
}

func TestParseMemoryLoadUptime(t *testing.T) {
	m, err := parseMeminfo(fixture(t, "meminfo"))
	if err != nil {
		t.Fatal(err)
	}
	if m.TotalBytes != 16384000*1024 || m.AvailableBytes == nil || *m.AvailableBytes != 8192000*1024 ||
		m.SwapTotalBytes != 4096000*1024 || m.SwapFreeBytes != 3072000*1024 {
		t.Errorf("memória: %+v", m)
	}
	old, err := parseMeminfo([]byte("MemTotal: 100 kB\nMemFree: 50 kB\n"))
	if err != nil || old.AvailableBytes != nil {
		t.Errorf("kernel sem MemAvailable: %+v %v", old, err)
	}
	l, err := parseLoadavg(fixture(t, "loadavg"))
	if err != nil || l != (Load{0.52, 1.25, 2}) {
		t.Errorf("carga: %+v %v", l, err)
	}
	up, err := parseUptime(fixture(t, "uptime"))
	if err != nil || up != 86400.25 {
		t.Errorf("uptime: %v %v", up, err)
	}
}

func TestParseRejectsMalformed(t *testing.T) {
	bad := map[string]error{}
	_, _, bad["stat vazio"] = parseStat(nil)
	_, _, bad["stat curto"] = parseStat([]byte("cpu 1 2\n"))
	_, bad["meminfo vazio"] = parseMeminfo(nil)
	_, bad["loadavg"] = parseLoadavg([]byte("1.0 NaN 2.0"))
	_, bad["uptime"] = parseUptime([]byte("-1 2"))
	_, bad["diskstats"] = parseDiskstats([]byte("8 0 sda 1 2\n"))
	_, bad["net/dev"] = parseNetDev([]byte("eth0: 1 2 3\n"))
	_, bad["mountinfo"] = parseMountinfo([]byte("lixo\n"))
	for name, err := range bad {
		if err == nil {
			t.Errorf("%s: esperado erro", name)
		}
	}
}

func TestDisksAreCountedOnce(t *testing.T) {
	disks, err := parseDiskstats(fixture(t, "diskstats"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, d := range disks {
		names = append(names, d.Device)
	}
	if want := []string{"sda", "nvme0n1", "xvda1"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("discos %v, esperado %v", names, want)
	}
	want := Disk{Device: "sda", Reads: 1000, ReadBytes: 20000 * 512, ReadMs: 500, Writes: 2000, WriteBytes: 40000 * 512, WriteMs: 900, BusyMs: 1200}
	if disks[0] != want {
		t.Errorf("sda: %+v", disks[0])
	}
}

func TestVirtualInterfacesAreIgnored(t *testing.T) {
	ifs, err := parseNetDev(fixture(t, "net/dev"))
	if err != nil {
		t.Fatal(err)
	}
	if len(ifs) != 2 || ifs[1].Name != "enp3s0f1" {
		t.Fatalf("interfaces: %+v", ifs)
	}
	want := NetInterface{Name: "eth0", RxBytes: 123456789, RxErrors: 1, RxDropped: 2, TxBytes: 987654, TxErrors: 3, TxDropped: 4}
	if ifs[0] != want {
		t.Errorf("eth0: %+v", ifs[0])
	}
}

func TestSelectMounts(t *testing.T) {
	all, err := parseMountinfo(fixture(t, "self/mountinfo"))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, m := range selectMounts(all) {
		got = append(got, m.Path)
	}
	// /dados está encoberto por um tmpfs, e /dados/dentro some junto.
	want := []string{"/", "/boot", "/mnt/backup", "/u01/ora data", "/var/lib/docker", "/var/tmp"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("montagens %q, esperado %q", got, want)
	}
}

func TestReadFirstTimeHasNoCPU(t *testing.T) {
	r := &Reader{proc: testProc, prober: newProber(func(p string) (Usage, error) {
		switch p {
		case "/mnt/backup":
			return Usage{}, &fs.PathError{Op: "statfs", Path: p, Err: fs.ErrPermission}
		case "/boot":
			return Usage{}, nil
		}
		return Usage{TotalBytes: 100, FreeBytes: 40, AvailableBytes: 30}, nil
	})}
	s := r.Read(context.Background())
	if s.CPU != nil {
		t.Error("primeira leitura não pode informar CPU")
	}
	if s.CPUs != 2 || s.Load == nil || s.Memory == nil || s.UptimeSeconds == nil || len(s.Disks) != 3 || len(s.Interfaces) != 2 {
		t.Errorf("leitura incompleta: %+v", s)
	}
	if len(s.Filesystems) != 4 {
		t.Errorf("sistemas de arquivos: %+v", s.Filesystems)
	}
	want := []Omission{
		{CollectorFilesystem, "/boot", "sem tamanho informado"},
		{CollectorFilesystem, "/mnt/backup", "sem permissão para o usuário do serviço"},
	}
	if !reflect.DeepEqual(s.Omitted, want) {
		t.Errorf("omissões: %+v", s.Omitted)
	}
	r.last.Idle -= 100 // como se a leitura anterior fosse mais antiga
	if s := r.Read(context.Background()); s.CPU == nil || s.CPU.Used != 0 {
		t.Errorf("segunda leitura: %+v", s.CPU)
	}
}

func TestReadMissingProc(t *testing.T) {
	r := &Reader{proc: t.TempDir(), prober: newProber(func(string) (Usage, error) { return Usage{}, nil })}
	s := r.Read(context.Background())
	if len(s.Omitted) != 7 {
		t.Fatalf("cada fonte ausente precisa de um motivo: %+v", s.Omitted)
	}
	for _, o := range s.Omitted {
		if !strings.Contains(o.Reason, "não existe") {
			t.Errorf("%s: %s", o.What, o.Reason)
		}
	}
	if s.CPU != nil || s.Load != nil || s.Memory != nil || s.UptimeSeconds != nil {
		t.Errorf("ausente não pode virar zero: %+v", s)
	}
}

func TestStuckMountDoesNotPileUp(t *testing.T) {
	release := make(chan struct{})
	var calls atomic.Int32
	var done sync.WaitGroup
	done.Add(1)
	p := newProber(func(path string) (Usage, error) {
		if path != "/nfs" {
			return Usage{TotalBytes: 1}, nil
		}
		if calls.Add(1) == 1 {
			defer done.Done()
			<-release
		}
		return Usage{TotalBytes: 2}, nil
	})
	p.timeout = 50 * time.Millisecond
	ctx := context.Background()
	res := p.probe(ctx, []string{"/nfs", "/"})
	if !errors.Is(res["/nfs"].err, errStatfsTimeout) || res["/"].err != nil {
		t.Fatalf("primeira coleta: %+v", res)
	}
	for range 5 {
		if res := p.probe(ctx, []string{"/nfs", "/"}); !errors.Is(res["/nfs"].err, errStatfsStuck) || res["/"].err != nil {
			t.Fatalf("montagem presa: %+v", res)
		}
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("%d consultas à montagem presa, esperado 1", n)
	}
	close(release)
	done.Wait()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if res := p.probe(ctx, []string{"/nfs"}); res["/nfs"].err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("a montagem não voltou a ser medida depois de responder")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestProbeLimit(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	var running atomic.Int32
	block := true
	p := newProber(func(string) (Usage, error) {
		running.Add(1)
		if block {
			<-release
		}
		return Usage{TotalBytes: 1}, nil
	})
	p.timeout, p.limit = 30*time.Millisecond, 2
	res := p.probe(context.Background(), []string{"/a", "/b", "/c", "/d"})
	if n := running.Load(); n != 2 {
		t.Fatalf("%d statfs ao mesmo tempo, limite 2", n)
	}
	if len(res) != 4 || !errors.Is(res["/d"].err, errStatfsFull) {
		t.Fatalf("resultados: %+v", res)
	}

	q := newProber(func(string) (Usage, error) { return Usage{TotalBytes: 1}, nil })
	q.limit = 2
	for path, r := range q.probe(context.Background(), []string{"/a", "/b", "/c", "/d", "/e"}) {
		if r.err != nil {
			t.Errorf("%s: %v (sem travamento, o limite só divide em grupos)", path, r.err)
		}
	}
}
