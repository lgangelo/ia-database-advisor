package main

import (
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"advisor/agent/internal/consent"
	"advisor/agent/internal/credentials"
)

const queryTextUsage = `Uso: advisor-agent db query-text <on|off|status> -instance-ref <uuid> [-config arquivo] [-yes]

  on       liga o envio do texto das consultas deste banco (pede confirmação; -yes dispensa)
  off      desliga; a plataforma apaga os textos guardados no próximo contato
  status   mostra se está ligado neste servidor

O texto das consultas só sai deste servidor se for ligado aqui. O app pode desligar, nunca ligar.
`

const queryTextNotice = `Texto das consultas do banco %q

O que passa a sair deste servidor:
  - o comando das consultas mais pesadas que já aparecem nas estatísticas, uma vez cada;
  - com nomes de tabelas, colunas e apelidos, como estão no comando.

O que não sai:
  - valores digitados (textos, números, datas): são trocados por ? aqui, antes do envio;
  - comentários;
  - comando que o agente não conseguir limpar com certeza: vai só o identificador.

Para desligar: advisor-agent db query-text off -instance-ref %s
Dono e administrador também desligam pelo app, e isso apaga os textos guardados.

`

func dbQueryText(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, queryTextUsage)
		return exitUsage
	}
	action := args[0]
	switch action {
	case "on", "off", "status":
	case "-h", "-help", "--help", "help":
		fmt.Fprint(stdout, queryTextUsage)
		return exitOK
	default:
		fmt.Fprintf(stderr, "comando desconhecido: db query-text %s\n\n%s", action, queryTextUsage)
		return exitUsage
	}
	fs, cfgPath := newFlags("query-text "+action, stderr)
	ref := fs.String("instance-ref", "", "UUID do banco cadastrado")
	yes := fs.Bool("yes", false, "ligar sem pedir confirmação")
	if err := fs.Parse(args[1:]); err != nil {
		return exitUsage
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "argumento não reconhecido: %s\n", fs.Arg(0))
		return exitUsage
	}
	store, ok := openStore(*cfgPath, stderr)
	if !ok {
		return exitUsage
	}
	id := strings.ToLower(strings.TrimSpace(*ref))
	if action == "off" {
		// Antes de procurar o cadastro: desligar tem de funcionar mesmo com as credenciais ilegíveis.
		removed, err := consent.Open(filepath.Dir(store.Path())).Disable(id)
		switch {
		case err != nil:
			fmt.Fprintln(stderr, "falha ao desligar:", err)
			return exitFailure
		case !removed:
			fmt.Fprintln(stdout, "O texto das consultas já estava desligado neste servidor.")
		default:
			fmt.Fprintln(stdout, "Texto das consultas desligado. Nada mais é enviado, e a plataforma apaga os textos guardados no próximo contato do agente (até alguns minutos). Não precisa reiniciar o serviço.")
		}
		return exitOK
	}
	all, err := store.List()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	i := slices.IndexFunc(all, func(e credentials.Entry) bool { return strings.EqualFold(e.InstanceRef, id) })
	if i < 0 {
		fmt.Fprintf(stderr, "banco %q não cadastrado (veja advisor-agent db list)\n", *ref)
		return exitUsage
	}
	e := all[i]
	consents, target := consent.Open(filepath.Dir(store.Path())), consent.Target(e)
	cur, err := consents.Get(e.InstanceRef, target)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if action == "status" {
		if cur == nil {
			fmt.Fprintf(stdout, "%s: texto das consultas DESLIGADO neste servidor. Nenhum comando é enviado.\n", e.Name)
		} else {
			fmt.Fprintf(stdout, "%s: texto das consultas LIGADO neste servidor desde %s, sem os valores digitados.\n", e.Name, cur.EnabledAt.Local().Format("02/01/2006 15:04"))
			fmt.Fprintln(stdout, "Se foi desligado pelo app, este servidor fica sabendo no próximo contato.")
		}
		return exitOK
	}
	if cur != nil {
		fmt.Fprintf(stdout, "O texto das consultas de %q já está ligado.\n", e.Name)
		return exitOK
	}
	fmt.Fprintf(stdout, queryTextNotice, e.Name, e.InstanceRef)
	if !*yes && !confirm(stdout, "Ligar? [s/N] ") {
		fmt.Fprintln(stdout, "Nada foi ligado.")
		return exitFailure
	}
	if _, _, err := consents.Enable(e.InstanceRef, target, time.Now()); err != nil {
		fmt.Fprintln(stderr, "falha ao ligar:", err)
		return exitFailure
	}
	fmt.Fprintln(stdout, "Ligado. Os primeiros textos aparecem no app em alguns minutos. Não precisa reiniciar o serviço.")
	return exitOK
}

// disableQueryText apaga a autorização de um banco que saiu do cadastro.
func disableQueryText(store *credentials.Store, ref string) error {
	_, err := consent.Open(filepath.Dir(store.Path())).Disable(strings.TrimSpace(ref))
	return err
}
