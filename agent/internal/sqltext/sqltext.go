// Package sqltext tira do texto de uma consulta todo valor digitado, antes de ele sair do servidor
// do cliente (D-25, T-177).
//
// O texto é quebrado em peças conforme as regras de cada banco e remontado só com o que foi
// reconhecido: palavras, nomes, marcadores de parâmetro e pontuação. Texto entre aspas, número,
// data, hexadecimal e valor em dinheiro viram "?"; comentários somem. O que não for reconhecido com
// certeza não é "consertado": Clean devolve false e só o identificador da consulta é enviado.
//
// A plataforma refaz a conferência por conta própria (packages/contracts/src/agent/query-text.ts).
// As duas usam os mesmos casos: packages/contracts/fixtures/agent/query-text/cases.json.
package sqltext

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Bancos aceitos (mesmos nomes do cadastro e do contrato).
const (
	SQLServer  = "sqlserver"
	PostgreSQL = "postgresql"
	Oracle     = "oracle"
)

const (
	// MaxInput: texto maior que isto não é lido até o fim, então não há como garantir a limpeza.
	MaxInput = 32000
	// MaxOutput é o limite do contrato (MAX_QUERY_TEXT_LENGTH), em bytes. O corte é feito depois da
	// limpeza e entre duas peças: nunca no meio de um valor.
	MaxOutput = 4000
	// Ellipsis marca o texto cortado por tamanho.
	Ellipsis = " …"
)

type kind int

const (
	word   kind = iota // palavra ou nome sem aspas
	quoted             // nome entre aspas ou colchetes
	param              // marcador de parâmetro (@p, :1, $1, ?)
	value              // valor retirado
	punct
)

type token struct {
	kind  kind
	text  string // como vai na saída; valor é sempre "?"
	name  string // nome sem aspas, sem o prefixo do parâmetro
	space string // "", " " ou "\n" antes da peça
}

// Clean devolve o texto sem valores. false = não dá para garantir: não envie nada além do id.
func Clean(engine, raw string) (string, bool) {
	toks, _, ok := lex(engine, raw)
	if !ok {
		return "", false
	}
	if engine == SQLServer {
		toks = dropParamList(toks)
	}
	if toks, ok = oneStatement(toks); !ok {
		return "", false
	}
	text := render(collapseIn(toks))
	if !Safe(engine, text) { // segunda leitura, sobre o que realmente vai sair
		return "", false
	}
	return text, true
}

// Safe diz se um texto já limpo continua sem nenhum valor, comentário ou comando recusado.
func Safe(engine, text string) bool {
	if len(text) > MaxOutput {
		return false
	}
	toks, changed, ok := lex(engine, strings.TrimSuffix(text, Ellipsis))
	if !ok || changed {
		return false
	}
	for _, t := range toks {
		if t.kind == punct && t.text == ";" {
			return false
		}
	}
	_, ok = oneStatement(toks)
	return ok
}

// lexer percorre o texto uma vez. fail = algo não reconhecido; changed = algum valor ou comentário
// foi retirado.
type lexer struct {
	engine  string
	s       []rune
	i       int
	gap     string
	toks    []token
	changed bool
	fail    bool
}

func lex(engine, raw string) (toks []token, changed, ok bool) {
	if engine != SQLServer && engine != PostgreSQL && engine != Oracle {
		return nil, false, false
	}
	if raw == "" || !utf8.ValidString(raw) || utf8.RuneCountInString(raw) > MaxInput {
		return nil, false, false
	}
	l := &lexer{engine: engine, s: []rune(raw)}
	for l.i < len(l.s) && !l.fail {
		l.next()
	}
	return l.toks, l.changed, !l.fail && len(l.toks) > 0
}

// at devolve o caractere n posições à frente; 0 depois do fim (NUL no texto é recusado à parte).
func (l *lexer) at(n int) rune {
	if l.i+n < len(l.s) {
		return l.s[l.i+n]
	}
	return 0
}

func (l *lexer) emit(k kind, text, name string) {
	l.toks = append(l.toks, token{kind: k, text: text, name: name, space: l.gap})
	l.gap = ""
}

func (l *lexer) emitValue() {
	l.changed = true
	l.emit(value, "?", "")
}

func (l *lexer) blank(newline bool) {
	if newline {
		l.gap = "\n"
	} else if l.gap == "" {
		l.gap = " "
	}
}

func isDigit(r rune) bool     { return r >= '0' && r <= '9' }
func isNameStart(r rune) bool { return r == '_' || unicode.IsLetter(r) }

func (l *lexer) isNamePart(r rune) bool {
	switch r {
	case '$':
		return true
	case '#':
		return l.engine != PostgreSQL // no PostgreSQL é operador
	case '@':
		return l.engine == SQLServer
	}
	return isNameStart(r) || isDigit(r)
}

func (l *lexer) next() {
	r, r1 := l.at(0), l.at(1)
	switch {
	case r == ' ' || r == '\t' || r == '\r' || r == '\n' || r == '\f' || r == '\v':
		l.blank(r == '\n')
		l.i++
	case r == '-' && r1 == '-':
		l.lineComment()
	case r == '/' && r1 == '*':
		l.blockComment()
	case r == '\'':
		l.i++
		l.plainString()
	case r == '"':
		l.doubleQuoted()
	case r == '[' && l.engine == SQLServer:
		l.brackets()
	case isDigit(r) || (r == '.' && isDigit(r1)):
		l.number()
	case r == '$':
		l.dollar()
	case r == '@' && l.engine == SQLServer:
		n := 1
		if r1 == '@' {
			n = 2
		}
		l.i += n
		l.parameter(strings.Repeat("@", n))
	case r == ':' && r1 == ':':
		l.i += 2
		l.emit(punct, "::", "")
	case r == ':' && l.engine == Oracle && (isDigit(r1) || isNameStart(r1)):
		l.i++
		l.parameter(":")
	case r == '?':
		l.i++
		l.emit(param, "?", "")
	case isNameStart(r) || (r == '#' && l.engine == SQLServer):
		l.word()
	case strings.ContainsRune("(),.;=<>!+-*/%|&^~{}:", r),
		l.engine == PostgreSQL && strings.ContainsRune("[]#@", r),
		l.engine == Oracle && r == '@':
		l.i++
		l.emit(punct, string(r), "")
	default: // controle, contrabarra, crase, símbolo ou espaço especial, aspas tipográficas...
		l.fail = true
	}
}

// lineComment vai até o fim da linha. Outras quebras de linha lá dentro são recusadas: se o banco
// terminasse o comentário antes, o resto dele viraria comando aqui.
func (l *lexer) lineComment() {
	for ; l.i < len(l.s) && l.s[l.i] != '\n'; l.i++ {
		switch l.s[l.i] {
		case '\r':
			if l.at(1) != '\n' {
				l.fail = true
				return
			}
		case '\u0085', '\u2028', '\u2029':
			l.fail = true
			return
		}
	}
	l.changed = true
	l.blank(false)
}

// blockComment: aninhado no SQL Server e no PostgreSQL; no Oracle o primeiro "*/" fecha.
func (l *lexer) blockComment() {
	depth := 1
	l.i += 2
	for l.i < len(l.s) {
		switch {
		case l.at(0) == '*' && l.at(1) == '/':
			l.i += 2
			if depth--; depth == 0 {
				l.changed = true
				l.blank(false)
				return
			}
		case l.at(0) == '/' && l.at(1) == '*' && l.engine != Oracle:
			l.i += 2
			depth++
		default:
			l.i++
		}
	}
	l.fail = true
}

// plainString lê até a aspa que fecha (aspa dobrada continua). l.i está depois da primeira aspa.
func (l *lexer) plainString() {
	for ; l.i < len(l.s); l.i++ {
		switch {
		case l.at(0) == '\\' && l.at(1) == '\'' && l.engine == PostgreSQL:
			// Com standard_conforming_strings desligado, \' não fecha. Não dá para saber daqui.
			l.fail = true
			return
		case l.at(0) == '\'' && l.at(1) == '\'':
			l.i++
		case l.at(0) == '\'':
			l.i++
			l.emitValue()
			return
		}
	}
	l.fail = true
}

// escapeString é o E'...' do PostgreSQL: a contrabarra protege o caractere seguinte.
func (l *lexer) escapeString() {
	for ; l.i < len(l.s); l.i++ {
		switch {
		case l.at(0) == '\\':
			l.i++
		case l.at(0) == '\'' && l.at(1) == '\'':
			l.i++
		case l.at(0) == '\'':
			l.i++
			l.emitValue()
			return
		}
	}
	l.fail = true
}

// oracleQuote é o q'[...]' do Oracle: termina no par do delimitador seguido de aspa.
func (l *lexer) oracleQuote() {
	closing := l.at(0)
	switch closing {
	case 0, ' ', '\t', '\r', '\n':
		l.fail = true
		return
	case '[':
		closing = ']'
	case '{':
		closing = '}'
	case '(':
		closing = ')'
	case '<':
		closing = '>'
	}
	for l.i++; l.i < len(l.s); l.i++ {
		if l.at(0) == closing && l.at(1) == '\'' {
			l.i += 2
			l.emitValue()
			return
		}
	}
	l.fail = true
}

// doubleQuoted: nome no PostgreSQL e no Oracle. No SQL Server depende de QUOTED_IDENTIFIER, que
// não se sabe daqui: é tratado sempre como valor.
func (l *lexer) doubleQuoted() {
	name, ok := l.delimited('"')
	switch {
	case !ok:
		l.fail = true
	case l.engine == SQLServer:
		l.emitValue()
	default:
		l.name(quoted, `"`+name+`"`, name)
	}
}

func (l *lexer) brackets() {
	name, ok := l.delimited(']')
	if !ok {
		l.fail = true
		return
	}
	l.name(quoted, "["+name+"]", name)
}

// delimited lê um nome até o delimitador; dobrado, faz parte do nome.
func (l *lexer) delimited(closing rune) (string, bool) {
	var b strings.Builder
	for l.i++; l.i < len(l.s); l.i++ {
		if l.at(0) == closing {
			if l.at(1) != closing {
				l.i++
				return b.String(), true
			}
			l.i++
		}
		b.WriteRune(l.at(0))
	}
	return "", false
}

var numberRe = regexp.MustCompile(`^(?:0[xX][0-9a-fA-F_]*|0[oObB][0-7_]+|(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9]+)?[fFdD]?)$`)

// number consome tudo o que estiver grudado e só aceita se for um número inteiro reconhecível:
// "1and" ou "12abc" são recusados.
func (l *lexer) number() {
	start := l.i
	for l.i < len(l.s) {
		r := l.at(0)
		sign := (r == '+' || r == '-') && l.i > start && (l.s[l.i-1] == 'e' || l.s[l.i-1] == 'E') && isDigit(l.at(1)) &&
			!strings.HasPrefix(strings.ToLower(string(l.s[start:min(start+2, len(l.s))])), "0x")
		if r != '.' && !sign && !l.isNamePart(r) {
			break
		}
		l.i++
	}
	if !numberRe.MatchString(string(l.s[start:l.i])) || l.at(0) == '\'' {
		l.fail = true
		return
	}
	l.emitValue()
}

func (l *lexer) dollar() {
	r1 := l.at(1)
	switch {
	case l.engine == PostgreSQL && isDigit(r1):
		l.i++
		l.parameter("$")
	case l.engine == PostgreSQL:
		l.dollarQuote()
	case l.engine == SQLServer && isNameStart(r1): // $action, $identity
		start := l.i
		l.i++
		l.run()
		l.name(word, string(l.s[start:l.i]), string(l.s[start+1:l.i]))
	case l.engine == SQLServer: // dinheiro: $12.50; sozinho vale zero
		l.i++
		l.emitValue()
		if n := len(l.toks); isDigit(l.at(0)) || l.at(0) == '.' {
			l.number()
			if !l.fail {
				l.toks = l.toks[:n]
			}
		}
	default:
		l.fail = true
	}
}

// dollarQuote é o $$...$$ ou $nome$...$nome$ do PostgreSQL.
func (l *lexer) dollarQuote() {
	end := l.i + 1
	for end < len(l.s) && (l.s[end] == '_' || l.s[end] < 0x80 && (unicode.IsLetter(l.s[end]) || isDigit(l.s[end]))) {
		end++
	}
	if end >= len(l.s) || l.s[end] != '$' {
		l.fail = true
		return
	}
	tag := string(l.s[l.i : end+1])
	rest := string(l.s[end+1:])
	at := strings.Index(rest, tag)
	if at < 0 {
		l.fail = true
		return
	}
	l.i = end + 1 + utf8.RuneCountInString(rest[:at]) + utf8.RuneCountInString(tag)
	l.emitValue()
}

func (l *lexer) run() string {
	start := l.i
	for l.i < len(l.s) && l.isNamePart(l.at(0)) {
		l.i++
	}
	return string(l.s[start:l.i])
}

// parameter lê o nome depois do prefixo. Número de parâmetro tem até 5 algarismos ($1, :1).
func (l *lexer) parameter(prefix string) {
	name := l.run()
	if name == "" || l.at(0) == '\'' {
		l.fail = true
		return
	}
	if strings.Trim(name, "0123456789") == "" {
		if len(name) > 5 || prefix[0] == '@' {
			l.fail = true
			return
		}
		l.emit(param, prefix+name, name)
		return
	}
	if prefix == "$" {
		l.fail = true
		return
	}
	l.name(param, prefix+name, name)
}

func (l *lexer) word() {
	w := l.run()
	low := strings.ToLower(w)
	if l.engine == PostgreSQL && strings.Contains(w, "$") {
		l.fail = true // nome com cifrão se confunde com $$...$$
		return
	}
	if l.engine == PostgreSQL && low == "u" && l.at(0) == '&' && (l.at(1) == '\'' || l.at(1) == '"') {
		if l.at(1) == '"' {
			l.fail = true
			return
		}
		l.i += 2
		l.plainString()
		return
	}
	if l.at(0) == '\'' {
		switch {
		case l.engine == Oracle && (low == "q" || low == "nq"):
			l.i++
			l.oracleQuote()
			return
		case l.engine == PostgreSQL && low == "e":
			l.i++
			l.escapeString()
			return
		case low == "n", l.engine == PostgreSQL && (low == "b" || low == "x"):
			l.i++
			l.plainString()
			return
		}
	}
	if low == "true" || low == "false" {
		l.emitValue()
		return
	}
	l.name(word, w, w)
}

var nameRe = regexp.MustCompile(`^[\p{L}_#][\p{L}0-9_$#]*$`)

// name emite um nome, ou "?" se ele puder carregar um valor: coluna gerada a partir de um dado
// ([João Silva], "2026-12-26"), tabela temporária com CPF, data ou protocolo no nome.
func (l *lexer) name(k kind, text, name string) {
	if len(name) > 128 || !nameRe.MatchString(name) || looksLikeValue(name) {
		l.emitValue()
		return
	}
	l.emit(k, text, name)
}

// looksLikeValue: 5 algarismos seguidos ou 8 no total.
func looksLikeValue(name string) bool {
	total, run := 0, 0
	for _, r := range name {
		if !isDigit(r) {
			run = 0
			continue
		}
		total++
		if run++; run >= 5 || total >= 8 {
			return true
		}
	}
	return false
}

// dropParamList tira a declaração que o SQL Server põe antes do comando parametrizado:
// (@p1 int,@p2 nvarchar(4000))SELECT ...
func dropParamList(toks []token) []token {
	if len(toks) < 2 || toks[0].text != "(" || toks[1].kind != param {
		return toks
	}
	depth := 0
	for i, t := range toks {
		if t.kind != punct {
			continue
		}
		switch t.text {
		case "(":
			depth++
		case ")":
			if depth--; depth == 0 {
				return toks[i+1:]
			}
		}
	}
	return toks
}

// Só consulta e alteração de dados. DDL, EXEC, blocos, SET e comandos de usuário ficam de fora: neles
// um valor pode vir sem aspas (IDENTIFIED BY abc, EXEC proc joao).
var allowedFirst = map[string]bool{"SELECT": true, "WITH": true, "INSERT": true, "UPDATE": true, "DELETE": true, "MERGE": true}

// Em qualquer lugar do comando. PIVOT transforma valores em nomes de coluna.
var forbidden = map[string]bool{"EXEC": true, "EXECUTE": true, "BEGIN": true, "DECLARE": true, "PIVOT": true, "UNPIVOT": true,
	"IDENTIFIED": true, "OPENROWSET": true, "OPENDATASOURCE": true, "OPENQUERY": true, "CREATE": true, "ALTER": true,
	"DROP": true, "GRANT": true, "REVOKE": true, "DENY": true}

// Comando que grava em algo com cara de segredo não é enviado, mesmo com o valor já retirado.
var secretRe = regexp.MustCompile(`senha|passw|pwd|secret|segred|token|api_?key|private_?key|credenc|credential`)

// oneStatement confere que há um comando só, de um tipo aceito, e tira o ponto e vírgula das pontas.
func oneStatement(toks []token) ([]token, bool) {
	isEnd := func(t token) bool { return t.kind == punct && t.text == ";" }
	for len(toks) > 0 && isEnd(toks[0]) {
		toks = toks[1:]
	}
	for len(toks) > 0 && isEnd(toks[len(toks)-1]) {
		toks = toks[:len(toks)-1]
	}
	first := 0
	for first < len(toks) && toks[first].kind == punct && toks[first].text == "(" {
		first++
	}
	if first == len(toks) || toks[first].kind != word || !allowedFirst[strings.ToUpper(toks[first].text)] {
		return nil, false
	}
	writes, secret := false, false
	for _, t := range toks {
		if isEnd(t) {
			return nil, false
		}
		if t.kind == word {
			up := strings.ToUpper(t.text)
			if forbidden[up] {
				return nil, false
			}
			writes = writes || up == "INSERT" || up == "UPDATE" || up == "MERGE"
		}
		secret = secret || t.name != "" && secretRe.MatchString(strings.ToLower(t.name))
	}
	return toks, !(writes && secret)
}

// collapseIn troca IN (?, ?, ?) por IN (?): o tamanho da lista também é dado do cliente.
func collapseIn(toks []token) []token {
	out := make([]token, 0, len(toks))
	is := func(i int, text string) bool { return i < len(toks) && toks[i].kind == punct && toks[i].text == text }
	for i := 0; i < len(toks); i++ {
		out = append(out, toks[i])
		if toks[i].kind != word || !strings.EqualFold(toks[i].text, "IN") || !is(i+1, "(") || i+2 >= len(toks) || toks[i+2].kind != value {
			continue
		}
		end := i + 3
		for is(end, ",") && end+1 < len(toks) && toks[end+1].kind == value {
			end += 2
		}
		if is(end, ")") {
			closing := toks[end]
			closing.space = ""
			out = append(out, toks[i+1], toks[i+2], closing)
			i = end
		}
	}
	return out
}

// render remonta o texto e corta por tamanho entre duas peças.
func render(toks []token) string {
	var b strings.Builder
	for i, t := range toks {
		sep := t.space
		if i == 0 {
			sep = ""
		} else if sep == "" && t.kind != punct && toks[i-1].kind != punct {
			sep = " " // DATE'...' vira DATE ?
		}
		if b.Len()+len(sep)+len(t.text) > MaxOutput-len(Ellipsis) {
			return b.String() + Ellipsis
		}
		b.WriteString(sep + t.text)
	}
	return b.String()
}
