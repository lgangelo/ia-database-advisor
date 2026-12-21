// Package buffer guarda localmente, em SQLite, os lotes que ainda não chegaram à plataforma.
//
// Driver: modernc.org/sqlite (Go puro, sem CGO — T-09). O buffer:
//   - sobrevive a restart (arquivo em disco, WAL, synchronous=FULL);
//   - aguenta pelo menos 24 h sem rede (idade mínima validada na configuração);
//   - tem teto de tamanho: ao passar dele, descarta os lotes MAIS ANTIGOS primeiro;
//   - descarta lotes mais velhos que a idade máxima;
//   - conta tudo que descartou, por motivo, para o heartbeat informar a plataforma;
//   - é idempotente pelo id do lote (o mesmo batchId não entra duas vezes).
//
// O buffer não conhece o formato do lote: guarda bytes já prontos para envio (ver payload).
package buffer

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"advisor/agent/internal/fsperm"
	_ "modernc.org/sqlite" // registra o driver "sqlite"
)

// FileName é o nome do arquivo do buffer dentro do diretório de dados.
const FileName = "buffer.db"

// schemaVersion é gravado em PRAGMA user_version.
const schemaVersion = 1

// Motivos de descarte (chaves da tabela stats).
const (
	DropCapacity = "capacity" // teto de tamanho atingido
	DropAge      = "age"      // mais velho que a idade máxima
	DropRejected = "rejected" // a plataforma recusou de forma definitiva (422, 413)
)

var (
	// ErrTooLarge: um lote sozinho é maior que o teto do buffer.
	ErrTooLarge = errors.New("lote maior que o limite do buffer")
	// ErrInvalid: lote sem id, tipo ou conteúdo.
	ErrInvalid = errors.New("lote inválido")
)

// Item é um lote pronto para envio.
type Item struct {
	Seq             int64     // ordem de chegada (preenchido pelo buffer)
	ID              string    // batchId: chave de idempotência
	Kind            string    // tipo do lote (ex.: telemetry); o transporte usa para achar a rota
	ContentType     string    // ex.: application/json
	ContentEncoding string    // ex.: gzip ("" = sem compressão)
	Body            []byte    // conteúdo exatamente como será enviado
	CreatedAt       time.Time // quando entrou no buffer
	Attempts        int       // tentativas de envio já feitas
	NextAttemptAt   time.Time // não enviar antes disto
}

// Options configura o buffer.
type Options struct {
	MaxBytes int64         // teto da soma dos conteúdos
	MaxAge   time.Duration // idade máxima de um lote
	Now      func() time.Time
}

// Stats resume o estado do buffer (vai no heartbeat — API_CONTRACTS §2.2).
type Stats struct {
	Items    int64
	Bytes    int64
	OldestAt time.Time // zero se vazio
	// Dropped conta lotes descartados por motivo desde a criação do arquivo.
	Dropped map[string]int64
}

// Store é o buffer persistente.
type Store struct {
	db   *sql.DB
	path string
	opt  Options
}

// Open abre (ou cria) o buffer em dir/buffer.db. O diretório fica com permissão 0700 e o arquivo
// (e o WAL) com 0600, mesmo se já existiam mais abertos: lotes podem conter nomes de bancos e
// textos de consulta já redigidos.
func Open(dir string, opt Options) (*Store, error) {
	if opt.MaxBytes <= 0 || opt.MaxAge <= 0 {
		return nil, errors.New("buffer: MaxBytes e MaxAge devem ser positivos")
	}
	if opt.Now == nil {
		opt.Now = time.Now
	}
	if err := fsperm.PrivateDir(dir); err != nil {
		return nil, fmt.Errorf("buffer: criar diretório: %w", err)
	}
	path := filepath.Join(dir, FileName)
	// Cria o arquivo antes do SQLite para nascer com 0600 (o WAL herda a permissão).
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("buffer: criar arquivo: %w", err)
	}
	_ = f.Close()
	for _, p := range []string{path, path + "-wal", path + "-shm"} {
		if err := fsperm.PrivateFile(p); err != nil {
			return nil, fmt.Errorf("buffer: permissão de %s: %w", filepath.Base(p), err)
		}
	}

	dsn := filepath.ToSlash(path) +
		"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(ON)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("buffer: abrir: %w", err)
	}
	// Uma conexão só: o SQLite serializa escritas de qualquer forma, e assim os PRAGMAs por
	// conexão valem sempre.
	db.SetMaxOpenConns(1)
	s := &Store{db: db, path: path, opt: opt}
	if err := s.migrate(context.Background()); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

// Path devolve o caminho do arquivo.
func (s *Store) Path() string { return s.path }

// Close fecha o banco (faz checkpoint do WAL).
func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate(ctx context.Context) error {
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return fmt.Errorf("buffer: ler versão: %w", err)
	}
	if v > schemaVersion {
		return fmt.Errorf("buffer: arquivo criado por versão mais nova do agente (schema %d > %d)", v, schemaVersion)
	}
	if v == schemaVersion {
		return nil
	}
	stmts := []string{
		// auto_vacuum só vale se definido antes de criar tabelas; devolve espaço ao disco
		// depois de descartes (incremental_vacuum em Prune).
		"PRAGMA auto_vacuum = INCREMENTAL",
		`CREATE TABLE IF NOT EXISTS items (
			seq              INTEGER PRIMARY KEY AUTOINCREMENT,
			id               TEXT    NOT NULL UNIQUE,
			kind             TEXT    NOT NULL,
			content_type     TEXT    NOT NULL,
			content_encoding TEXT    NOT NULL DEFAULT '',
			created_at       INTEGER NOT NULL,
			size             INTEGER NOT NULL,
			attempts         INTEGER NOT NULL DEFAULT 0,
			next_attempt_at  INTEGER NOT NULL,
			body             BLOB    NOT NULL
		)`,
		"CREATE INDEX IF NOT EXISTS items_ready ON items (next_attempt_at, seq)",
		"CREATE INDEX IF NOT EXISTS items_created ON items (created_at)",
		`CREATE TABLE IF NOT EXISTS stats (
			key   TEXT    PRIMARY KEY,
			value INTEGER NOT NULL
		)`,
		fmt.Sprintf("PRAGMA user_version = %d", schemaVersion),
	}
	for _, q := range stmts {
		if _, err := s.db.ExecContext(ctx, q); err != nil {
			return fmt.Errorf("buffer: migração: %w", err)
		}
	}
	return nil
}

// Enqueue grava um lote. Se o teto for ultrapassado, descarta os lotes mais antigos até caber
// e devolve quantos descartou. Um id já existente é ignorado (idempotente).
func (s *Store) Enqueue(ctx context.Context, it Item) (dropped int, err error) {
	if it.ID == "" || it.Kind == "" || it.ContentType == "" || len(it.Body) == 0 {
		return 0, ErrInvalid
	}
	size := int64(len(it.Body))
	if size > s.opt.MaxBytes {
		return 0, ErrTooLarge
	}
	now := s.opt.Now()
	if it.CreatedAt.IsZero() {
		it.CreatedAt = now
	}
	if it.NextAttemptAt.IsZero() {
		it.NextAttemptAt = it.CreatedAt
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var exists int
	if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM items WHERE id = ?", it.ID).Scan(&exists); err != nil {
		return 0, err
	}
	if exists > 0 {
		return 0, nil
	}

	var total int64
	if err := tx.QueryRowContext(ctx, "SELECT COALESCE(SUM(size), 0) FROM items").Scan(&total); err != nil {
		return 0, err
	}
	excess := total + size - s.opt.MaxBytes
	if excess > 0 {
		n, freed, err := dropOldest(ctx, tx, excess)
		if err != nil {
			return 0, err
		}
		if err := addStat(ctx, tx, DropCapacity, int64(n), freed); err != nil {
			return 0, err
		}
		dropped = n
	}

	_, err = tx.ExecContext(ctx,
		`INSERT INTO items (id, kind, content_type, content_encoding, created_at, size, attempts, next_attempt_at, body)
		 VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
		it.ID, it.Kind, it.ContentType, it.ContentEncoding, it.CreatedAt.UnixMilli(), size, it.NextAttemptAt.UnixMilli(), it.Body)
	if err != nil {
		return 0, err
	}
	return dropped, tx.Commit()
}

// dropOldest apaga os lotes mais antigos até liberar pelo menos need bytes.
func dropOldest(ctx context.Context, tx *sql.Tx, need int64) (n int, freed int64, err error) {
	rows, err := tx.QueryContext(ctx, "SELECT seq, size FROM items ORDER BY seq")
	if err != nil {
		return 0, 0, err
	}
	var cut int64 = -1
	for freed < need && rows.Next() {
		var seq, size int64
		if err := rows.Scan(&seq, &size); err != nil {
			_ = rows.Close()
			return 0, 0, err
		}
		cut = seq
		freed += size
		n++
	}
	if err := rows.Close(); err != nil {
		return 0, 0, err
	}
	if cut < 0 {
		return 0, 0, nil
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM items WHERE seq <= ?", cut); err != nil {
		return 0, 0, err
	}
	return n, freed, nil
}

func addStat(ctx context.Context, tx *sql.Tx, reason string, items, bytes int64) error {
	if items == 0 {
		return nil
	}
	for key, v := range map[string]int64{"dropped_items_" + reason: items, "dropped_bytes_" + reason: bytes} {
		if _, err := tx.ExecContext(ctx,
			"INSERT INTO stats (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = value + excluded.value",
			key, v); err != nil {
			return err
		}
	}
	return nil
}

// Ready devolve até limit lotes prontos para envio (NextAttemptAt <= agora), do mais antigo
// para o mais novo.
func (s *Store) Ready(ctx context.Context, limit int) ([]Item, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq, id, kind, content_type, content_encoding, created_at, attempts, next_attempt_at, body
		 FROM items WHERE next_attempt_at <= ? ORDER BY seq LIMIT ?`,
		s.opt.Now().UnixMilli(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Item
	for rows.Next() {
		var it Item
		var created, next int64
		if err := rows.Scan(&it.Seq, &it.ID, &it.Kind, &it.ContentType, &it.ContentEncoding, &created, &it.Attempts, &next, &it.Body); err != nil {
			return nil, err
		}
		it.CreatedAt = time.UnixMilli(created).UTC()
		it.NextAttemptAt = time.UnixMilli(next).UTC()
		out = append(out, it)
	}
	return out, rows.Err()
}

// Ack remove um lote entregue.
func (s *Store) Ack(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM items WHERE id = ?", id)
	return err
}

// Retry registra uma tentativa falha e adia o próximo envio do lote.
func (s *Store) Retry(ctx context.Context, id string, next time.Time) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE items SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?", next.UnixMilli(), id)
	return err
}

// Reject remove um lote que a plataforma recusou de forma definitiva e conta o descarte.
func (s *Store) Reject(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var size int64
	err = tx.QueryRowContext(ctx, "SELECT size FROM items WHERE id = ?", id).Scan(&size)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM items WHERE id = ?", id); err != nil {
		return err
	}
	if err := addStat(ctx, tx, DropRejected, 1, size); err != nil {
		return err
	}
	return tx.Commit()
}

// Prune descarta lotes mais velhos que MaxAge e devolve espaço ao disco.
func (s *Store) Prune(ctx context.Context) (dropped int, err error) {
	cutoff := s.opt.Now().Add(-s.opt.MaxAge).UnixMilli()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	var n, bytes int64
	if err := tx.QueryRowContext(ctx,
		"SELECT COUNT(*), COALESCE(SUM(size), 0) FROM items WHERE created_at < ?", cutoff).Scan(&n, &bytes); err != nil {
		return 0, err
	}
	if n == 0 {
		return 0, nil
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM items WHERE created_at < ?", cutoff); err != nil {
		return 0, err
	}
	if err := addStat(ctx, tx, DropAge, n, bytes); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	if _, err := s.db.ExecContext(ctx, "PRAGMA incremental_vacuum"); err != nil {
		return int(n), fmt.Errorf("buffer: vacuum: %w", err)
	}
	return int(n), nil
}

// Stats devolve o resumo atual.
func (s *Store) Stats(ctx context.Context) (Stats, error) {
	st := Stats{Dropped: map[string]int64{}}
	var oldest sql.NullInt64
	if err := s.db.QueryRowContext(ctx,
		"SELECT COUNT(*), COALESCE(SUM(size), 0), MIN(created_at) FROM items").Scan(&st.Items, &st.Bytes, &oldest); err != nil {
		return Stats{}, err
	}
	if oldest.Valid {
		st.OldestAt = time.UnixMilli(oldest.Int64).UTC()
	}
	rows, err := s.db.QueryContext(ctx, "SELECT key, value FROM stats WHERE key LIKE 'dropped_items_%'")
	if err != nil {
		return Stats{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var v int64
		if err := rows.Scan(&k, &v); err != nil {
			return Stats{}, err
		}
		st.Dropped[k[len("dropped_items_"):]] = v
	}
	return st, rows.Err()
}

// DroppedTotal soma os descartes de todos os motivos (campo buffer.droppedBatches do heartbeat).
func (s Stats) DroppedTotal() int64 {
	var n int64
	for _, v := range s.Dropped {
		n += v
	}
	return n
}
