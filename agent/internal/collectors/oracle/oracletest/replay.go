// Package oracletest reproduz resultados gravados do Oracle para os testes do coletor e do
// "db add", sem banco.
//
// Formato do arquivo (testdata/*.json):
//
//	{
//	  "description": "…",
//	  "results": {
//	    "oracle.instance": [ { "version_full": "19.21.0.0.0", … } ],
//	    "oracle.sysstat#2": [ … ],                  // resultado da 2ª chamada (opcional)
//	    "oracle.locks": { "ora": 942, "message": "…" },
//	    "*": { "network": true }                    // qualquer script: falha de rede
//	  }
//	}
package oracletest

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"regexp"
	"sync"

	"github.com/sijms/go-ora/v2/network"

	"advisor/agent/internal/collectors/oracle"
	"advisor/agent/internal/collectors/querytext"
)

type result struct {
	rows []oracle.Row
	err  error
}

// Os identificadores de query_text.sql são trocados no texto; o replay desfaz a troca.
var queryIDs = regexp.MustCompile(`IN \('[0-9a-z',]+'\)`)

// Replay é um oracle.Querier com resultados gravados.
type Replay struct {
	byText  map[string]string
	results map[string]result

	mu      sync.Mutex
	calls   map[string]int
	queries []string
}

// Load lê um arquivo de resultados gravados.
func Load(path string) (*Replay, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f struct {
		Results map[string]json.RawMessage `json:"results"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	scripts, err := oracle.LoadScripts()
	if err != nil {
		return nil, err
	}
	r := &Replay{byText: map[string]string{}, results: map[string]result{}, calls: map[string]int{}}
	for id, s := range scripts {
		r.byText[s.Text] = id
	}
	for key, raw := range f.Results {
		var rows []oracle.Row
		if err := json.Unmarshal(raw, &rows); err == nil {
			r.results[key] = result{rows: rows}
			continue
		}
		var e struct {
			Ora     int    `json:"ora"`
			Message string `json:"message"`
			Network bool   `json:"network"`
		}
		if err := json.Unmarshal(raw, &e); err != nil {
			return nil, fmt.Errorf("%s: resultado %s inválido: %w", path, key, err)
		}
		if e.Network {
			r.results[key] = result{err: &net.OpError{Op: "dial", Net: "tcp", Err: fmt.Errorf("connection refused")}}
		} else {
			r.results[key] = result{err: &network.OracleError{ErrCode: e.Ora, ErrMsg: e.Message}}
		}
	}
	return r, nil
}

// Query implementa oracle.Querier.
func (r *Replay) Query(_ context.Context, query string) ([]oracle.Row, error) {
	id, ok := r.byText[query]
	if !ok {
		id, ok = r.byText[queryIDs.ReplaceAllString(query, "IN ("+querytext.Placeholder+")")]
	}
	if !ok {
		return nil, fmt.Errorf("replay: consulta que não é um script de coleta")
	}
	r.mu.Lock()
	r.calls[id]++
	n := r.calls[id]
	r.queries = append(r.queries, query)
	r.mu.Unlock()
	if res, ok := r.results["*"]; ok {
		return nil, res.err
	}
	if res, ok := r.results[fmt.Sprintf("%s#%d", id, n)]; ok {
		return res.rows, res.err
	}
	if res, ok := r.results[id]; ok {
		return res.rows, res.err
	}
	return nil, fmt.Errorf("replay: sem resultado gravado para %s", id)
}

// Calls devolve quantas vezes o script do coletor foi executado.
func (r *Replay) Calls(id string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls[id]
}
