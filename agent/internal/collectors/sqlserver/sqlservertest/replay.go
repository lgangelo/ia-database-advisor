// Package sqlservertest reproduz resultados gravados do SQL Server para os testes do coletor e
// do "db add", sem banco.
//
// Formato do arquivo (testdata/*.json):
//
//	{
//	  "description": "…",
//	  "results": {
//	    "sqlserver.instance": [ { "product_version": "15.0.4415.2", … } ],
//	    "sqlserver.query_store@app": [ … ],      // escopo banco: coletor@banco
//	    "sqlserver.query_store@app#2": [ … ],    // resultado da 2ª chamada (opcional)
//	    "sqlserver.sessions": { "error": 300, "message": "…" },
//	    "*": { "network": true }                  // qualquer script: falha de rede
//	  }
//	}
package sqlservertest

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"regexp"
	"sync"

	"advisor/agent/internal/collectors/querytext"
	"advisor/agent/internal/collectors/sqlserver"
)

// SQLError imita o mssql.Error do go-mssqldb (número do erro do SQL Server).
type SQLError struct {
	Number  int32
	Message string
}

func (e SQLError) Error() string         { return fmt.Sprintf("mssql: %s (%d)", e.Message, e.Number) }
func (e SQLError) SQLErrorNumber() int32 { return e.Number }

type result struct {
	rows []sqlserver.Row
	err  error
}

// Os identificadores de query_text.sql são trocados no texto; o replay desfaz a troca.
var queryIDs = regexp.MustCompile(`IN \(0x[0-9A-Fx,]+\)`)

// Replay é um sqlserver.Querier com resultados gravados.
type Replay struct {
	byText  map[string]string // texto do script → coletor
	results map[string]result

	mu    sync.Mutex
	calls map[string]int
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
	scripts, err := sqlserver.LoadScripts()
	if err != nil {
		return nil, err
	}
	r := &Replay{byText: map[string]string{}, results: map[string]result{}, calls: map[string]int{}}
	for id, s := range scripts {
		r.byText[s.Text] = id
	}
	for key, raw := range f.Results {
		var rows []sqlserver.Row
		if err := json.Unmarshal(raw, &rows); err == nil {
			r.results[key] = result{rows: rows}
			continue
		}
		var e struct {
			Error   int32  `json:"error"`
			Message string `json:"message"`
			Network bool   `json:"network"`
		}
		if err := json.Unmarshal(raw, &e); err != nil {
			return nil, fmt.Errorf("%s: resultado %s inválido: %w", path, key, err)
		}
		if e.Network {
			r.results[key] = result{err: &net.OpError{Op: "dial", Net: "tcp", Err: fmt.Errorf("connection refused")}}
		} else {
			r.results[key] = result{err: SQLError{Number: e.Error, Message: e.Message}}
		}
	}
	return r, nil
}

// MustLoad é Load que entra em pânico (para variáveis de teste).
func MustLoad(path string) *Replay {
	r, err := Load(path)
	if err != nil {
		panic(err)
	}
	return r
}

// Query implementa sqlserver.Querier.
func (r *Replay) Query(_ context.Context, database, query string) ([]sqlserver.Row, error) {
	id, ok := r.byText[query]
	if !ok {
		id, ok = r.byText[queryIDs.ReplaceAllString(query, "IN ("+querytext.Placeholder+")")]
	}
	if !ok {
		return nil, fmt.Errorf("replay: consulta que não é um script de coleta")
	}
	key := id
	if database != "" {
		key += "@" + database
	}
	r.mu.Lock()
	r.calls[key]++
	n := r.calls[key]
	r.mu.Unlock()
	if res, ok := r.results["*"]; ok {
		return nil, res.err
	}
	if res, ok := r.results[fmt.Sprintf("%s#%d", key, n)]; ok {
		return res.rows, res.err
	}
	if res, ok := r.results[key]; ok {
		return res.rows, res.err
	}
	return nil, fmt.Errorf("replay: sem resultado gravado para %s", key)
}

// Calls devolve quantas vezes o script (chave coletor[@banco]) foi executado.
func (r *Replay) Calls(key string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls[key]
}
