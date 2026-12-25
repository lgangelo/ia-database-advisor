package hostmetrics

import (
	"fmt"
	"path"
	"sort"
	"strconv"
	"strings"
)

// Mount é uma linha de /proc/self/mountinfo. É a visão do próprio serviço: inclui as montagens
// que o systemd faz para isolá-lo.
type Mount struct {
	ID, Parent int
	Device     string // major:minor
	Root       string // parte do sistema de arquivos que está montada ("/" = inteiro)
	Path       string
	FSType     string
	Source     string
}

func parseMountinfo(b []byte) ([]Mount, error) {
	var out []Mount
	for line := range lines(b) {
		if strings.TrimSpace(line) == "" {
			continue
		}
		// id pai major:minor raiz ponto opções [campos opcionais] - tipo origem opções
		left, right, ok := strings.Cut(line, " - ")
		l, r := strings.Fields(left), strings.Fields(right)
		if !ok || len(l) < 6 || len(r) < 2 {
			return nil, fmt.Errorf("linha em formato inesperado: %q", line)
		}
		id, err1 := strconv.Atoi(l[0])
		parent, err2 := strconv.Atoi(l[1])
		if err1 != nil || err2 != nil {
			return nil, fmt.Errorf("linha sem identificador: %q", line)
		}
		out = append(out, Mount{
			ID: id, Parent: parent, Device: l[2],
			Root: unescape(l[3]), Path: unescape(l[4]),
			FSType: r[0], Source: unescape(r[1]),
		})
	}
	return out, nil
}

// unescape desfaz os escapes octais do kernel (\040 = espaço).
func unescape(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if v, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// realFS são os sistemas de arquivos que guardam dados. Lista do que entra, e não do que sai:
// tipo virtual novo no kernel não vira métrica por engano. overlay, tmpfs, autofs, squashfs e
// iso9660 ficam de fora de propósito.
var realFS = map[string]bool{
	"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true, "zfs": true,
	"bcachefs": true, "f2fs": true, "jfs": true, "reiserfs": true, "vfat": true, "exfat": true,
	"ntfs": true, "ntfs3": true, "fuseblk": true, "nfs": true, "nfs4": true, "cifs": true,
	"smb3": true, "ceph": true, "glusterfs": true, "fuse.glusterfs": true, "ocfs2": true,
	"gfs2": true, "acfs": true, "vxfs": true, "gpfs": true, "lustre": true,
}

// containerDirs: montagens dentro destes diretórios são de contêiner. O próprio diretório pode
// ser um disco dedicado e conta.
var containerDirs = []string{
	"/var/lib/docker/", "/var/lib/containers/", "/var/lib/containerd/", "/var/lib/kubelet/",
	"/var/lib/rancher/", "/var/lib/lxc/", "/var/lib/lxd/", "/var/snap/", "/snap/", "/run/",
}

// selectMounts escolhe uma montagem por sistema de arquivos: só tipos reais, visíveis no
// caminho, fora de contêiner e de loop. O mesmo dispositivo montado mais de uma vez (bind,
// subvolume btrfs, montagens do isolamento do systemd) conta uma vez, pelo sistema de arquivos
// inteiro e pelo caminho mais curto.
func selectMounts(all []Mount) []Mount {
	byID := make(map[int]Mount, len(all))
	children := map[int][]Mount{}
	for _, m := range all {
		byID[m.ID] = m
		children[m.Parent] = append(children[m.Parent], m)
	}
	best := map[string]Mount{}
	for _, m := range all {
		if !realFS[m.FSType] || strings.HasPrefix(m.Source, "/dev/loop") || inContainerDir(m.Path) || covered(m, byID, children) {
			continue
		}
		if cur, ok := best[m.Device]; !ok || better(m, cur) {
			best[m.Device] = m
		}
	}
	out := make([]Mount, 0, len(best))
	for _, m := range best {
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

func inContainerDir(p string) bool {
	for _, d := range containerDirs {
		if strings.HasPrefix(p, d) {
			return true
		}
	}
	return false
}

func better(a, b Mount) bool {
	if (a.Root == "/") != (b.Root == "/") {
		return a.Root == "/"
	}
	if len(a.Path) != len(b.Path) {
		return len(a.Path) < len(b.Path)
	}
	return a.Path < b.Path
}

// covered diz se outra montagem esconde m: o caminho levaria a outro sistema de arquivos, e o
// statfs mediria o errado. Sobe pelos pais de m; em cada nível, um filho que não é ancestral de m
// e está montado no caminho de m (ou acima dele) o encobre.
func covered(m Mount, byID map[int]Mount, children map[int][]Mount) bool {
	chain := map[int]bool{}
	for cur, ok := m, true; ok && !chain[cur.ID]; cur, ok = byID[cur.Parent] {
		for _, c := range children[cur.ID] {
			if c.ID != cur.ID && !chain[c.ID] && isUnder(m.Path, c.Path) {
				return true
			}
		}
		chain[cur.ID] = true
	}
	return false
}

func isUnder(p, dir string) bool {
	p, dir = path.Clean(p), path.Clean(dir)
	return p == dir || dir == "/" || strings.HasPrefix(p, dir+"/")
}
