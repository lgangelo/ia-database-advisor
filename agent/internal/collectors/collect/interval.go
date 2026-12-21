package collect

import "time"

// SlowInterval deriva o intervalo do ciclo lento do intervalo vigente: max(atual, piso). Com
// current nil devolve nil (o scheduler fica no intervalo fixo da tarefa).
func SlowInterval(current func() time.Duration, floor time.Duration) func() time.Duration {
	if current == nil {
		return nil
	}
	return func() time.Duration { return max(current(), floor) }
}
