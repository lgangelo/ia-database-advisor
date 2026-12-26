// Package postgresqltest reproduz resultados gravados do PostgreSQL para os testes do coletor e
// do "db add", sem banco.
//
// Formato do arquivo (testdata/*.json):
//
//	{
//	  "description": "…",
//	  "results": {
//	    "postgresql.instance": [ { "server_version_num": 170002, … } ],
//	    "postgresql.statements#2": [ … ],                 // resultado da 2ª chamada (opcional)
//	    "postgresql.locks": { "sqlstate": "42501", "message": "…" },
//	    "*": { "network": true }                           // qualquer script: falha de rede
//	  }
//	}
package postgresqltest

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"regexp"
	"sync"

	"advisor/agent/internal/collectors/postgresql"
	"advisor/agent/internal/collectors/querytext"
)

// PgError imita o *pgconn.PgError (código SQLSTATE).
type PgError struct {
	Code    string
	Message string
}

func (e *PgError) Error() string    { return fmt.Sprintf("ERROR: %s (SQLSTATE %s)", e.Message, e.Code) }
func (e *PgError) SQLState() string { return e.Code }

type result struct {
	rows []postgresql.Row
	err  error
}

// O schema do pg_stat_statements é trocado no texto antes da consulta; o replay desfaz a troca.
var schemaRef = regexp.MustCompile(`"(?:[^"]|"")+"\.pg_stat_statements\(`)

// Os identificadores de query_text.sql também.
var queryIDs = regexp.MustCompile(`'\{[-0-9,]+\}'`)

// Replay é um postgresql.Querier com resultados gravados.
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
	scripts, err := postgresql.LoadScripts()
	if err != nil {
		return nil, err
	}
	r := &Replay{byText: map[string]string{}, results: map[string]result{}, calls: map[string]int{}}
	for id, s := range scripts {
		r.byText[s.Text] = id
	}
	for key, raw := range f.Results {
		var rows []postgresql.Row
		if err := json.Unmarshal(raw, &rows); err == nil {
			r.results[key] = result{rows: rows}
			continue
		}
		var e struct {
			SQLState string `json:"sqlstate"`
			Message  string `json:"message"`
			Network  bool   `json:"network"`
		}
		if err := json.Unmarshal(raw, &e); err != nil {
			return nil, fmt.Errorf("%s: resultado %s inválido: %w", path, key, err)
		}
		if e.Network {
			r.results[key] = result{err: &net.OpError{Op: "dial", Net: "tcp", Err: fmt.Errorf("connection refused")}}
		} else {
			r.results[key] = result{err: &PgError{Code: e.SQLState, Message: e.Message}}
		}
	}
	return r, nil
}

// Query implementa postgresql.Querier.
func (r *Replay) Query(_ context.Context, _ string, query string) ([]postgresql.Row, error) {
	id, ok := r.byText[query]
	if !ok {
		text := schemaRef.ReplaceAllString(query, "@pgss_schema@.pg_stat_statements(")
		id, ok = r.byText[queryIDs.ReplaceAllString(text, "'{"+querytext.Placeholder+"}'")]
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

// Queries devolve os textos executados, na ordem.
func (r *Replay) Queries() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.queries...)
}
