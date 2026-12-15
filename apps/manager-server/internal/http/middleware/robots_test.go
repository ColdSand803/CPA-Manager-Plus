package middleware

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func assertSingleNoIndexHeader(t *testing.T, header http.Header) {
	t.Helper()
	got := header.Values(RobotsTagHeader)
	want := []string{NoIndexRobotsTag}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s = %q, want %q", RobotsTagHeader, got, want)
	}
}

type nonFlushableWriter struct {
	header http.Header
	status int
}

func (w *nonFlushableWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}

func (w *nonFlushableWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return len(p), nil
}

func (w *nonFlushableWriter) WriteHeader(statusCode int) {
	w.status = statusCode
}

func TestSetNoIndexHeaderHandlesNilAndSingleValue(t *testing.T) {
	SetNoIndexHeader(nil)

	rr := httptest.NewRecorder()
	rr.Header().Add(RobotsTagHeader, "index")
	rr.Header().Add(RobotsTagHeader, "follow")
	SetNoIndexHeader(rr)
	SetNoIndexHeader(rr)

	assertSingleNoIndexHeader(t, rr.Header())
}

func TestNoIndexStampsExplicitImplicitEmptyAndNilHandlers(t *testing.T) {
	cases := []struct {
		name       string
		handler    http.Handler
		wantStatus int
	}{
		{
			name: "explicit write",
			handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Add(RobotsTagHeader, "index, follow")
				w.WriteHeader(http.StatusCreated)
				_, _ = w.Write([]byte("ok"))
			}),
			wantStatus: http.StatusCreated,
		},
		{
			name: "implicit 200 write",
			handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_, _ = w.Write([]byte("ok"))
			}),
			wantStatus: http.StatusOK,
		},
		{
			name: "empty handler",
			handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Del(RobotsTagHeader)
			}),
			wantStatus: http.StatusOK,
		},
		{
			name:       "nil handler defaults to 404",
			handler:    nil,
			wantStatus: http.StatusNotFound,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rr := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/management.html", nil)
			NoIndex(NoIndex(tc.handler)).ServeHTTP(rr, req)

			if rr.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rr.Code, tc.wantStatus)
			}
			res := rr.Result()
			t.Cleanup(func() { _ = res.Body.Close() })
			assertSingleNoIndexHeader(t, res.Header)
		})
	}

	t.Run("103 early hints followed by 200 on real server", func(t *testing.T) {
		srv := httptest.NewServer(NoIndex(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Add("Link", "</app.css>; rel=preload; as=style")
			w.WriteHeader(http.StatusEarlyHints)
			w.Header().Add(RobotsTagHeader, "index")
			w.WriteHeader(http.StatusOK)
		})))
		defer srv.Close()

		resp, err := srv.Client().Get(srv.URL + "/hints")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
		assertSingleNoIndexHeader(t, resp.Header)
	})
}

func TestNoIndexDeduplicatesReverseProxyAndWorksWithRequestLoggerAndRecovery(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Add(RobotsTagHeader, "index, follow")
		w.Header().Add(RobotsTagHeader, "all")
		_, _ = io.WriteString(w, "upstream")
	}))
	defer upstream.Close()

	target, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	mux := http.NewServeMux()
	mux.Handle("/proxy", proxy)
	mux.HandleFunc("/panic", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Del(RobotsTagHeader)
		panic("boom")
	})

	srv := httptest.NewServer(NoIndex(Recovery(RequestLogger(mux))))
	defer srv.Close()

	t.Run("proxied response", func(t *testing.T) {
		resp, err := srv.Client().Get(srv.URL + "/proxy")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		assertSingleNoIndexHeader(t, resp.Header)
	})

	t.Run("recovered panic 500", func(t *testing.T) {
		resp, err := srv.Client().Get(srv.URL + "/panic")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusInternalServerError {
			t.Fatalf("status = %d, want 500", resp.StatusCode)
		}
		assertSingleNoIndexHeader(t, resp.Header)
	})
}

func TestNoIndexFlushErrorPropagatesUnsupported(t *testing.T) {
	raw := &nonFlushableWriter{}
	var flushErr error
	handler := NoIndex(RequestLogger(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		flushErr = http.NewResponseController(w).Flush()
		w.WriteHeader(http.StatusNoContent)
	})))

	handler.ServeHTTP(raw, httptest.NewRequest(http.MethodGet, "/noflush", nil))

	if !errors.Is(flushErr, http.ErrNotSupported) {
		t.Fatalf("Flush() error = %v, want %v", flushErr, http.ErrNotSupported)
	}
	if raw.status != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", raw.status)
	}
	assertSingleNoIndexHeader(t, raw.Header())
}

func TestNoIndexPreservesFlushAndHijackThroughRequestLoggerWithoutStamping101(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/stream", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: ok\n\n")
		if err := http.NewResponseController(w).Flush(); err != nil {
			t.Errorf("ResponseController.Flush() error: %v", err)
		}
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, _ *http.Request) {
		conn, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Errorf("ResponseController.Hijack() error: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		_ = rw.Flush()
	})

	srv := httptest.NewServer(NoIndex(Recovery(RequestLogger(mux))))
	defer srv.Close()

	streamResp, err := srv.Client().Get(srv.URL + "/stream")
	if err != nil {
		t.Fatal(err)
	}
	_ = streamResp.Body.Close()
	assertSingleNoIndexHeader(t, streamResp.Header)

	addr := strings.TrimPrefix(srv.URL, "http://")
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, _ = io.WriteString(conn, "GET /ws HTTP/1.1\r\nHost: "+addr+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	reader := bufio.NewReader(conn)
	statusLine, err := reader.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101 Switching Protocols") {
		t.Fatalf("statusLine = %q, err = %v", statusLine, err)
	}
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
		if strings.HasPrefix(strings.ToLower(line), strings.ToLower(RobotsTagHeader)+":") {
			t.Fatalf("unexpected X-Robots-Tag on 101 upgrade: %q", line)
		}
	}
}
