package sqlserver

import (
	"context"
	"errors"
	"fmt"
	"net"
	"testing"
)

type fakeSQLError int32

func (e fakeSQLError) Error() string         { return fmt.Sprintf("mssql: erro %d", int32(e)) }
func (e fakeSQLError) SQLErrorNumber() int32 { return int32(e) }

func TestClassify(t *testing.T) {
	cases := []struct {
		err  error
		code string
	}{
		{fakeSQLError(18456), CodeAuthFailed},
		{fakeSQLError(300), CodePermissionDenied},
		{&CollectError{Collector: "sqlserver.waits", Err: fakeSQLError(297)}, CodePermissionDenied},
		{fakeSQLError(208), CodeQuery},
		{context.DeadlineExceeded, CodeTimeout},
		{&net.OpError{Op: "dial", Err: errors.New("recusada")}, CodeConnection},
		{errors.New("outra coisa"), CodeQuery},
	}
	for _, c := range cases {
		code, msg := Classify(c.err)
		if code != c.code || msg == "" {
			t.Errorf("%v: %s %q, esperado %s", c.err, code, msg, c.code)
		}
	}
	if code, _ := Classify(nil); code != "" {
		t.Error("nil")
	}
}
