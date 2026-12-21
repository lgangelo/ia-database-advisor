package sqlserver

import "testing"

func TestWaitClass(t *testing.T) {
	cases := []struct {
		wait  string
		class string
		idle  bool
	}{
		{"LCK_M_IX", "lock", false},
		{"PAGELATCH_EX", "buffer_latch", false},
		{"PAGEIOLATCH_SH", "buffer_io", false},
		{"LATCH_EX", "latch", false},
		{"SOS_SCHEDULER_YIELD", "cpu", false},
		{"THREADPOOL", "worker_thread", false},
		{"RESOURCE_SEMAPHORE_QUERY_COMPILE", "compilation", false},
		{"RESOURCE_SEMAPHORE", "memory", false},
		{"WRITELOG", "tran_log_io", false},
		{"LOGMGR_FLUSH", "tran_log_io", false},
		{"ASYNC_NETWORK_IO", "network_io", false},
		{"CXPACKET", "parallelism", false},
		{"CXCONSUMER", "parallelism", false},
		{"PREEMPTIVE_OS_WRITEFILEGATHER", "preemptive", false},
		{"HADR_SYNC_COMMIT", "replication", false},
		{"HADR_THROTTLE_LOG_RATE_GOVERNOR", "log_rate_governor", false},
		{"IO_COMPLETION", "other_disk_io", false},
		{"SQLTRACE_FILE_WRITE_IO_COMPLETION", "tracing", false},
		{"DTC_STATE", "transaction", false},
		{"lck_m_s", "lock", false},
		{"ALGUMA_ESPERA_NOVA", "other", false},
		{"LAZYWRITER_SLEEP", "", true},
		{"SLEEP_TASK", "", true},
		{"SLEEP_BPOOL_FLUSH", "", true},
		{"XE_TIMER_EVENT", "", true},
		{"BROKER_RECEIVE_WAITFOR", "", true},
		{"LOGMGR_QUEUE", "", true},
		{"CHKPT", "", true},
		{"WAITFOR", "", true},
		{"PREEMPTIVE_XE_GETTARGETSTATE", "", true},
		{"QDS_PERSIST_TASK_MAIN_LOOP_SLEEP", "", true},
	}
	for _, c := range cases {
		class, idle := WaitClass(c.wait)
		if class != c.class || idle != c.idle {
			t.Errorf("%s: (%q, %v), esperado (%q, %v)", c.wait, class, idle, c.class, c.idle)
		}
	}
}
