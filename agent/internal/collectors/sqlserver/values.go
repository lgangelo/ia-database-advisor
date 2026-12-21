package sqlserver

import "advisor/agent/internal/collectors/collect"

// Row é uma linha de resultado (coluna em minúsculas → valor do driver).
type Row = collect.Row

var (
	num  = collect.Num
	str  = collect.Str
	flag = collect.Flag
	tm   = collect.Tm
	need = collect.Need
)
