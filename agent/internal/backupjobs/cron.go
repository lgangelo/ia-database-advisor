package backupjobs

import (
	"errors"
	"strconv"
	"strings"
	"time"
)

var cronMacros = map[string]string{
	"@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
	"@daily":  "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *",
}

var (
	monthNames = []string{"jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"}
	dayNames   = []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}
)

var errSchedule = errors.New("horário do cron não reconhecido")

// parseField devolve os valores aceitos por um campo (listas, faixas, passos e nomes).
func parseField(s string, lo, hi int, names []string) (map[int]bool, error) {
	out := map[int]bool{}
	value := func(v string) (int, error) {
		for i, n := range names {
			if strings.EqualFold(v, n) {
				return i + lo, nil
			}
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < lo || n > hi {
			return 0, errSchedule
		}
		return n, nil
	}
	for _, part := range strings.Split(s, ",") {
		rng, stepText, hasStep := strings.Cut(part, "/")
		step := 1
		if hasStep {
			n, err := strconv.Atoi(stepText)
			if err != nil || n < 1 {
				return nil, errSchedule
			}
			step = n
		}
		from, to := lo, hi
		if rng != "*" {
			a, b, isRange := strings.Cut(rng, "-")
			n, err := value(a)
			if err != nil {
				return nil, err
			}
			from = n
			if isRange {
				if to, err = value(b); err != nil {
					return nil, err
				}
			} else if !hasStep {
				to = n
			}
			if to < from {
				return nil, errSchedule
			}
		}
		for v := from; v <= to; v += step {
			out[v] = true
		}
	}
	return out, nil
}

// MaxGap é a maior espera normal entre duas execuções de um horário de cron (cinco campos ou
// @daily e afins). Só de segunda a sexta, por exemplo, dá 72 horas: é o fim de semana.
func MaxGap(schedule string) (time.Duration, error) {
	if m, ok := cronMacros[strings.ToLower(schedule)]; ok {
		schedule = m
	}
	f := strings.Fields(schedule)
	if len(f) != 5 {
		return 0, errSchedule
	}
	var sets [5]map[int]bool
	for i, x := range []struct {
		lo, hi int
		names  []string
	}{{0, 59, nil}, {0, 23, nil}, {1, 31, nil}, {1, 12, monthNames}, {0, 7, dayNames}} {
		set, err := parseField(f[i], x.lo, x.hi, x.names)
		if err != nil {
			return 0, err
		}
		sets[i] = set
	}
	if sets[4][7] { // 7 também é domingo
		sets[4][0] = true
	}
	var minutes []int
	for h := 0; h < 24; h++ {
		for m := 0; m < 60; m++ {
			if sets[1][h] && sets[0][m] {
				minutes = append(minutes, h*60+m)
			}
		}
	}
	// Dia do mês e da semana: com os dois restritos, o cron roda se um deles bater.
	anyDay := strings.HasPrefix(f[2], "*") || strings.HasPrefix(f[4], "*")
	const dayMinutes = 24 * 60
	last, gap := -1, 0
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for d := 0; d < 3*366; d++ {
		day := start.AddDate(0, 0, d)
		dom, dow := sets[2][day.Day()], sets[4][int(day.Weekday())]
		if !sets[3][int(day.Month())] || (anyDay && !(dom && dow)) || (!anyDay && !dom && !dow) {
			continue
		}
		for _, m := range minutes {
			at := d*dayMinutes + m
			if last >= 0 {
				gap = max(gap, at-last)
			}
			last = at
		}
	}
	if gap == 0 {
		return 0, errSchedule
	}
	return time.Duration(gap) * time.Minute, nil
}
