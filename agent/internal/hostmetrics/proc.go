package hostmetrics

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
)

// CPUTimes são os contadores da linha "cpu" de /proc/stat, em ticks desde o boot. guest e
// guest_nice ficam de fora: o kernel já os soma em user e nice.
type CPUTimes struct {
	User, Nice, System, Idle, IOWait, IRQ, SoftIRQ, Steal uint64
}

func (c CPUTimes) total() uint64 {
	return c.User + c.Nice + c.System + c.Idle + c.IOWait + c.IRQ + c.SoftIRQ + c.Steal
}

// CPUUsage é o uso de CPU entre duas leituras, em proporção (0 a 1) de todas as CPUs. Used não
// inclui a espera de disco: durante o iowait a CPU está livre.
type CPUUsage struct {
	Used, IOWait float64
}

// usageBetween calcula o uso entre duas leituras. ok é false quando não há intervalo a medir ou
// os contadores recomeçaram.
func usageBetween(prev, cur CPUTimes) (u CPUUsage, ok bool) {
	pt, ct := prev.total(), cur.total()
	if ct <= pt {
		return CPUUsage{}, false
	}
	total := float64(ct - pt)
	// O kernel documenta que idle e iowait podem recuar um pouco: recuo conta como zero.
	iowait := delta(prev.IOWait, cur.IOWait)
	idle := delta(prev.Idle, cur.Idle)
	return CPUUsage{
		Used:   clampRatio((total - idle - iowait) / total),
		IOWait: clampRatio(iowait / total),
	}, true
}

func delta(prev, cur uint64) float64 {
	if cur < prev {
		return 0
	}
	return float64(cur - prev)
}

func clampRatio(v float64) float64 { return math.Min(1, math.Max(0, v)) }

// parseStat lê /proc/stat: contadores somados e número de CPUs ligadas.
func parseStat(b []byte) (CPUTimes, int, error) {
	var (
		t     CPUTimes
		cpus  int
		found bool
	)
	for line := range lines(b) {
		f := strings.Fields(line)
		if len(f) == 0 || !strings.HasPrefix(f[0], "cpu") {
			continue
		}
		if f[0] != "cpu" {
			cpus++
			continue
		}
		if len(f) < 6 {
			return CPUTimes{}, 0, errors.New("linha cpu com colunas de menos")
		}
		dst := []*uint64{&t.User, &t.Nice, &t.System, &t.Idle, &t.IOWait, &t.IRQ, &t.SoftIRQ, &t.Steal}
		for i, p := range dst {
			if i+1 >= len(f) {
				break
			}
			v, err := strconv.ParseUint(f[i+1], 10, 64)
			if err != nil {
				return CPUTimes{}, 0, fmt.Errorf("linha cpu: %w", err)
			}
			*p = v
		}
		found = true
	}
	if !found {
		return CPUTimes{}, 0, errors.New("linha cpu ausente")
	}
	return t, cpus, nil
}

// Load é a carga média de 1, 5 e 15 minutos.
type Load struct {
	One, Five, Fifteen float64
}

func parseLoadavg(b []byte) (Load, error) {
	f := strings.Fields(string(b))
	if len(f) < 3 {
		return Load{}, errors.New("formato inesperado")
	}
	var v [3]float64
	for i := range v {
		n, err := parseFinite(f[i])
		if err != nil {
			return Load{}, err
		}
		v[i] = n
	}
	return Load{One: v[0], Five: v[1], Fifteen: v[2]}, nil
}

func parseUptime(b []byte) (float64, error) {
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0, errors.New("arquivo vazio")
	}
	return parseFinite(f[0])
}

func parseFinite(s string) (float64, error) {
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, err
	}
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0, fmt.Errorf("valor inesperado %q", s)
	}
	return v, nil
}

// Memory é o resumo de /proc/meminfo, em bytes. Available é a estimativa do próprio kernel e não
// existe antes do Linux 3.14: nil nesse caso (não dá para deduzir com segurança).
type Memory struct {
	TotalBytes     uint64
	AvailableBytes *uint64
	SwapTotalBytes uint64
	SwapFreeBytes  uint64
}

func parseMeminfo(b []byte) (Memory, error) {
	vals := map[string]uint64{}
	for line := range lines(b) {
		name, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		switch name {
		case "MemTotal", "MemAvailable", "SwapTotal", "SwapFree":
		default:
			continue
		}
		f := strings.Fields(rest)
		if len(f) != 2 || f[1] != "kB" {
			return Memory{}, fmt.Errorf("%s em formato inesperado", name)
		}
		kb, err := strconv.ParseUint(f[0], 10, 64)
		if err != nil || kb > math.MaxUint64/1024 {
			return Memory{}, fmt.Errorf("%s com valor inválido", name)
		}
		vals[name] = kb * 1024
	}
	if vals["MemTotal"] == 0 {
		return Memory{}, errors.New("MemTotal ausente")
	}
	m := Memory{TotalBytes: vals["MemTotal"], SwapTotalBytes: vals["SwapTotal"]}
	m.SwapFreeBytes = min(vals["SwapFree"], m.SwapTotalBytes)
	if v, ok := vals["MemAvailable"]; ok {
		v = min(v, m.TotalBytes)
		m.AvailableBytes = &v
	}
	return m, nil
}

// Disk são os contadores de um disco em /proc/diskstats, desde o boot.
type Disk struct {
	Device     string
	Reads      uint64
	ReadBytes  uint64
	ReadMs     uint64
	Writes     uint64
	WriteBytes uint64
	WriteMs    uint64
	BusyMs     uint64
}

// sectorSize: /proc/diskstats conta sempre em setores de 512 bytes, seja qual for o disco.
const sectorSize = 512

// parseDiskstats devolve só discos inteiros (ver wholeDisks).
func parseDiskstats(b []byte) ([]Disk, error) {
	var all []Disk
	for line := range lines(b) {
		f := strings.Fields(line)
		if len(f) == 0 {
			continue
		}
		if len(f) < 14 {
			return nil, errors.New("linha com colunas de menos")
		}
		var n [11]uint64
		for i := range n {
			v, err := strconv.ParseUint(f[3+i], 10, 64)
			if err != nil {
				return nil, fmt.Errorf("disco %s: %w", f[2], err)
			}
			n[i] = v
		}
		all = append(all, Disk{
			Device: f[2],
			Reads:  n[0], ReadBytes: n[2] * sectorSize, ReadMs: n[3],
			Writes: n[4], WriteBytes: n[6] * sectorSize, WriteMs: n[7],
			BusyMs: n[9],
		})
	}
	return wholeDisks(all), nil
}

// Dispositivos que não são disco (loop, memória, óptico) ou que ficam por cima de outros já
// contados (LVM/multipath/cripto = dm-, RAID por software = md, drbd, bcache).
var skippedDisks = []string{"loop", "ram", "zram", "sr", "fd", "dm-", "md", "drbd", "bcache"}

// wholeDisks tira o que contaria a mesma E/S em dobro. Uma entrada é partição quando o disco dela
// também está na lista: sda1 com sda, nvme0n1p1 com nvme0n1. Um xvda1 sem xvda (comum em algumas
// nuvens) é o próprio disco e fica.
func wholeDisks(all []Disk) []Disk {
	names := map[string]bool{}
	for _, d := range all {
		names[d.Device] = true
	}
	out := make([]Disk, 0, len(all))
	for _, d := range all {
		if hasNumberedPrefix(d.Device, skippedDisks) || isPartition(d.Device, names) {
			continue
		}
		out = append(out, d)
	}
	return out
}

func isPartition(name string, names map[string]bool) bool {
	base := strings.TrimRight(name, "0123456789")
	if base == name || base == "" {
		return false
	}
	if names[base] {
		return true
	}
	// Disco cujo nome termina em número separa a partição com "p": nvme0n1p1, mmcblk0p2.
	disk, ok := strings.CutSuffix(base, "p")
	return ok && disk != "" && isDigit(disk[len(disk)-1]) && names[disk]
}

// NetInterface são os contadores de uma interface em /proc/net/dev, desde que ela subiu.
type NetInterface struct {
	Name                         string
	RxBytes, RxErrors, RxDropped uint64
	TxBytes, TxErrors, TxDropped uint64
}

func parseNetDev(b []byte) ([]NetInterface, error) {
	var out []NetInterface
	for line := range lines(b) {
		// As duas linhas de cabeçalho usam "|". O nome pode vir colado ao primeiro número.
		i := strings.LastIndexByte(line, ':')
		if i < 0 || strings.Contains(line, "|") {
			continue
		}
		name := strings.TrimSpace(line[:i])
		if name == "" || virtualInterface(name) {
			continue
		}
		f := strings.Fields(line[i+1:])
		if len(f) < 16 {
			return nil, fmt.Errorf("interface %s com colunas de menos", name)
		}
		n := NetInterface{Name: name}
		for col, p := range map[int]*uint64{
			0: &n.RxBytes, 2: &n.RxErrors, 3: &n.RxDropped,
			8: &n.TxBytes, 10: &n.TxErrors, 11: &n.TxDropped,
		} {
			v, err := strconv.ParseUint(f[col], 10, 64)
			if err != nil {
				return nil, fmt.Errorf("interface %s: %w", name, err)
			}
			*p = v
		}
		out = append(out, n)
	}
	return out, nil
}

// Interfaces de contêiner e túneis (qualquer sufixo) e as que só repetem o tráfego de placas já
// contadas: bridges, bond, team e VLAN (prefixo seguido de número).
var (
	virtualPrefixes = []string{
		"veth", "docker", "br-", "virbr", "vnet", "cali", "cilium", "lxc", "flannel", "cni",
		"podman", "kube", "nodelocaldns", "ovs", "vxlan", "genev", "tunl", "gre", "sit", "ip6tnl",
		"ip6gre", "ip_vti", "ip6_vti", "erspan", "dummy", "ifb", "macvtap",
	}
	stackedPrefixes = []string{"br", "bond", "team", "vlan", "tap", "tun", "wg"}
)

func virtualInterface(name string) bool {
	if name == "lo" || strings.Contains(name, ".") {
		return true // eth0.100 é VLAN: o tráfego já está em eth0
	}
	for _, p := range virtualPrefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return hasNumberedPrefix(name, stackedPrefixes)
}

// hasNumberedPrefix: name é um dos prefixos seguido de um dígito (md0, mas não mdisk).
func hasNumberedPrefix(name string, prefixes []string) bool {
	for _, p := range prefixes {
		if rest, ok := strings.CutPrefix(name, p); ok && rest != "" && isDigit(rest[0]) {
			return true
		}
	}
	return false
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

// lines percorre as linhas de um arquivo já lido.
func lines(b []byte) func(yield func(string) bool) {
	return func(yield func(string) bool) {
		sc := bufio.NewScanner(bytes.NewReader(b))
		sc.Buffer(nil, len(b)+1)
		for sc.Scan() {
			if !yield(sc.Text()) {
				return
			}
		}
	}
}
