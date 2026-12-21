package sqlserver

import "strings"

// Classes de wait (rótulo wait_class). Seguem as categorias que a Microsoft documenta para
// sys.query_store_wait_stats, em snake_case. As esperas ociosas/de fundo não viram métrica.
//
// Lista de esperas ociosas: as que só indicam thread parada esperando trabalho (filas, timers,
// sleeps) e não atrasam consulta nenhuma. Incluir uma aqui faz a série dela sumir; tirar uma
// faz aparecer. Mudanças entram com teste em waitclass_test.go.
var idleWaitList = []string{
	"BROKER_EVENTHANDLER", "BROKER_RECEIVE_WAITFOR", "BROKER_TASK_STOP", "BROKER_TO_FLUSH",
	"BROKER_TRANSMITTER", "CHECKPOINT_QUEUE", "CHKPT", "CLR_AUTO_EVENT", "CLR_MANUAL_EVENT",
	"CLR_SEMAPHORE", "DBMIRROR_DBM_EVENT", "DBMIRROR_EVENTS_QUEUE", "DBMIRROR_WORKER_QUEUE",
	"DBMIRRORING_CMD", "DIRTY_PAGE_POLL", "DISPATCHER_QUEUE_SEMAPHORE", "EXECSYNC", "FSAGENT",
	"FT_IFTS_SCHEDULER_IDLE_WAIT", "FT_IFTSHC_MUTEX", "HADR_CLUSAPI_CALL",
	"HADR_FILESTREAM_IOMGR_IOCOMPLETION", "HADR_LOGCAPTURE_WAIT", "HADR_NOTIFICATION_DEQUEUE",
	"HADR_TIMER_TASK", "HADR_WORK_QUEUE", "KSOURCE_WAKEUP", "LAZYWRITER_SLEEP", "LOGMGR_QUEUE",
	"MEMORY_ALLOCATION_EXT", "ONDEMAND_TASK_QUEUE", "PARALLEL_REDO_DRAIN_WORKER",
	"PARALLEL_REDO_LOG_CACHE", "PARALLEL_REDO_TRAN_LIST", "PARALLEL_REDO_WORKER_SYNC",
	"PARALLEL_REDO_WORKER_WAIT_WORK", "PREEMPTIVE_OS_FLUSHFILEBUFFERS",
	"PREEMPTIVE_XE_GETTARGETSTATE", "PVS_PREALLOCATE", "PWAIT_ALL_COMPONENTS_INITIALIZED",
	"PWAIT_DIRECTLOGCONSUMER_GETNEXT", "PWAIT_EXTENSIBILITY_CLEANUP_TASK",
	"QDS_PERSIST_TASK_MAIN_LOOP_SLEEP", "QDS_ASYNC_QUEUE",
	"QDS_CLEANUP_STALE_QUERIES_TASK_MAIN_LOOP_SLEEP", "QDS_SHUTDOWN_QUEUE",
	"REDO_THREAD_PENDING_WORK", "REQUEST_FOR_DEADLOCK_SEARCH", "RESOURCE_QUEUE",
	"SERVER_IDLE_CHECK", "SNI_HTTP_ACCEPT", "SOS_WORK_DISPATCHER", "SP_SERVER_DIAGNOSTICS_SLEEP",
	"SQLTRACE_BUFFER_FLUSH", "SQLTRACE_INCREMENTAL_FLUSH_SLEEP", "SQLTRACE_WAIT_ENTRIES",
	"STARTUP_DEPENDENCY_MANAGER", "UCS_SESSION_REGISTRATION", "VDI_CLIENT_OTHER",
	"WAIT_FOR_RESULTS", "WAITFOR", "WAITFOR_TASKSHUTDOWN", "WAIT_XTP_RECOVERY",
	"WAIT_XTP_HOST_WAIT", "WAIT_XTP_OFFLINE_CKPT_NEW_LOG", "WAIT_XTP_CKPT_CLOSE",
	"XE_DISPATCHER_JOIN", "XE_DISPATCHER_WAIT", "XE_TIMER_EVENT", "XE_LIVE_TARGET_TVF",
	"BROKER_DISPATCHER", "SOS_WORKER_MIGRATION",
}

var idleWaits = map[string]bool{}

var idlePrefixes = []string{"SLEEP_"}

var exactClassList = []struct{ wait, class string }{
	{"SOS_SCHEDULER_YIELD", "cpu"},
	{"THREADPOOL", "worker_thread"},
	{"RESOURCE_SEMAPHORE_QUERY_COMPILE", "compilation"},
	{"TRANSACTION_MUTEX", "transaction"},
	{"LOGBUFFER", "tran_log_io"},
	{"WRITELOG", "tran_log_io"},
	{"ASYNC_NETWORK_IO", "network_io"},
	{"NET_WAITFOR_PACKET", "network_io"},
	{"PROXY_NETWORK_IO", "network_io"},
	{"EXTERNAL_SCRIPT_NETWORK_IOF", "network_io"},
	{"CXPACKET", "parallelism"},
	{"CXCONSUMER", "parallelism"},
	{"CXSYNC_PORT", "parallelism"},
	{"CXSYNC_CONSUMER", "parallelism"},
	{"EXCHANGE", "parallelism"},
	{"HTBUILD", "parallelism"},
	{"HTDELETE", "parallelism"},
	{"HTMEMO", "parallelism"},
	{"HTREINIT", "parallelism"},
	{"HTREPARTITION", "parallelism"},
	{"BMPALLOCATION", "parallelism"},
	{"BMPBUILD", "parallelism"},
	{"BMPREPARTITION", "parallelism"},
	{"BPSORT", "parallelism"},
	{"RESOURCE_SEMAPHORE", "memory"},
	{"CMEMTHREAD", "memory"},
	{"CMEMPARTITIONED", "memory"},
	{"EE_PMOLOCK", "memory"},
	{"RESERVED_MEMORY_ALLOCATION_EXT", "memory"},
	{"MEMORY_GRANT_UPDATE", "memory"},
	{"TRACEWRITE", "tracing"},
	{"SQLTRACE_LOCK", "tracing"},
	{"SQLTRACE_PENDING_BUFFER_WRITERS", "tracing"},
	{"SQLTRACE_SHUTDOWN", "tracing"},
	{"QUERY_TRACEOUT", "tracing"},
	{"TRACE_EVTNOTIF", "tracing"},
	{"MSSEARCH", "full_text_search"},
	{"PWAIT_RESOURCE_SEMAPHORE_FT_PARALLEL_QUERY_SYNC", "full_text_search"},
	{"ASYNC_IO_COMPLETION", "other_disk_io"},
	{"IO_COMPLETION", "other_disk_io"},
	{"BACKUPIO", "other_disk_io"},
	{"WRITE_COMPLETION", "other_disk_io"},
	{"IO_QUEUE_LIMIT", "other_disk_io"},
	{"IO_RETRY", "other_disk_io"},
	{"LOG_RATE_GOVERNOR", "log_rate_governor"},
	{"POOL_LOG_RATE_GOVERNOR", "log_rate_governor"},
	{"HADR_THROTTLE_LOG_RATE_GOVERNOR", "log_rate_governor"},
	{"INSTANCE_LOG_RATE_GOVERNOR", "log_rate_governor"},
	{"REPLICA_WRITES", "replication"},
}

var exactClass = map[string]string{}

func init() {
	for _, w := range idleWaitList {
		idleWaits[w] = true
	}
	for _, e := range exactClassList {
		exactClass[e.wait] = e.class
	}
}

// prefixClass: avaliados em ordem; o primeiro que casa vence.
var prefixClass = []struct{ prefix, class string }{
	{"LCK_M_", "lock"},
	{"PAGELATCH_", "buffer_latch"},
	{"PAGEIOLATCH_", "buffer_io"},
	{"LATCH_", "latch"},
	{"SQLCLR", "sql_clr"},
	{"CLR", "sql_clr"},
	{"DBMIRROR", "mirroring"},
	{"XACT", "transaction"},
	{"DTC", "transaction"},
	{"TRAN_MARKLATCH_", "transaction"},
	{"MSQL_XACT_", "transaction"},
	{"PREEMPTIVE_", "preemptive"},
	{"BROKER_", "service_broker"},
	{"LOGMGR", "tran_log_io"},
	{"SQLTRACE_FILE_", "tracing"},
	{"FT_", "full_text_search"},
	{"FULLTEXT", "full_text_search"},
	{"SE_REPL_", "replication"},
	{"REPL_", "replication"},
	{"PWAIT_HADR_", "replication"},
	{"HADR_", "replication"},
	{"FCB_REPLICA_", "replication"},
}

// WaitClass devolve a classe de um tipo de wait e se ele é ocioso (não vira métrica).
func WaitClass(waitType string) (class string, idle bool) {
	w := strings.ToUpper(strings.TrimSpace(waitType))
	if idleWaits[w] {
		return "", true
	}
	for _, p := range idlePrefixes {
		if strings.HasPrefix(w, p) {
			return "", true
		}
	}
	if c, ok := exactClass[w]; ok {
		return c, false
	}
	for _, p := range prefixClass {
		if strings.HasPrefix(w, p.prefix) {
			return p.class, false
		}
	}
	return "other", false
}
