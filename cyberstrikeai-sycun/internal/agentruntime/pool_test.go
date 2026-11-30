package agentruntime

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"
)

const pidWorkerBody = `input.on('line',line=>{const r=JSON.parse(line);
if(r.type==='run')send({type:'result',result:{status:'completed',response:String(process.pid),history:[]}});
if(r.type==='cancel')send({type:'result',result:{status:'canceled',response:String(process.pid),history:[]}});});`

func idleCount() int {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	n := 0
	for _, list := range pool.idle {
		n += len(list)
	}
	return n
}

func TestPoolReusesWarmWorkerAcrossRuns(t *testing.T) {
	p := fixtureWorker(t, pidWorkerBody)
	ctx := context.Background()
	var pids []string
	for i := 0; i < 3; i++ {
		res, err := p.Run(ctx, Request{RunID: fmt.Sprintf("reuse-%d", i)}, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		pids = append(pids, res.Response)
	}
	if pids[0] == "" || pids[0] != pids[1] || pids[1] != pids[2] {
		t.Fatalf("expected one reused worker PID, got %v", pids)
	}
}

func TestPoolCancelDestroysWorkerAndNextRunGetsFreshPID(t *testing.T) {
	p := fixtureWorker(t, `input.on('line',line=>{const r=JSON.parse(line);
if(r.type==='run')send({type:'tool_call',call:{id:'wait',name:'wait',arguments:{}}});
if(r.type==='tool_result')send({type:'result',result:{status:'completed',response:String(process.pid),history:[]}});
if(r.type==='cancel')send({type:'result',result:{status:'canceled',response:String(process.pid),history:[]}});});`)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started := make(chan struct{})
	go func() { <-started; cancel() }()
	canceled, err := p.Run(ctx, Request{RunID: "cancel-me"}, func(c context.Context, _ ToolCall) (ToolResult, error) {
		close(started)
		<-c.Done()
		return ToolResult{}, c.Err()
	}, nil, nil)
	if err == nil || canceled == nil || canceled.Response == "" {
		t.Fatalf("expected canceled result with old PID, got result=%+v err=%v", canceled, err)
	}
	fresh, err := p.Run(context.Background(), Request{RunID: "fresh"}, func(context.Context, ToolCall) (ToolResult, error) {
		return ToolResult{Content: "ok"}, nil
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if fresh.Response == "" || fresh.Response == canceled.Response {
		t.Fatalf("expected a fresh worker PID after cancel, old=%q new=%q", canceled.Response, fresh.Response)
	}
}

func TestPoolConcurrentRunsRaceFreeAndCloseReapsIdle(t *testing.T) {
	p := fixtureWorker(t, pidWorkerBody)
	var wg sync.WaitGroup
	errs := make(chan error, 64)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 3; j++ {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				res, err := p.Run(ctx, Request{RunID: fmt.Sprintf("conc-%d-%d", i, j)}, nil, nil, nil)
				cancel()
				if err != nil {
					errs <- err
					return
				}
				if res.Response == "" {
					errs <- fmt.Errorf("empty worker PID")
					return
				}
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if idleCount() == 0 {
		t.Fatal("expected pooled idle workers after concurrent runs")
	}
	CloseIdleWorkers()
	if n := idleCount(); n != 0 {
		t.Fatalf("CloseIdleWorkers left %d idle workers", n)
	}
}

func TestPoolDiscardsWorkerWhenResultArrivesWithInFlightSiblingTool(t *testing.T) {
	p := fixtureWorker(t, `let runCount=0;input.on('line',line=>{const r=JSON.parse(line);
if(r.type==='run'){
  if(++runCount===1){
    send({type:'tool_call',call:{id:'fast',name:'fast',arguments:{}}});
    send({type:'tool_call',call:{id:'slow',name:'slow',arguments:{}}});
  } else {
    send({type:'result',result:{status:'completed',response:String(process.pid),history:[]}});
  }
}
if(r.type==='tool_result'&&r.id==='fast'){
  send({type:'result',result:{status:'completed',response:String(process.pid),history:[]}});
}});`)

	slowStarted := make(chan struct{})
	first, err := p.Run(context.Background(), Request{RunID: "early-settle"}, func(c context.Context, call ToolCall) (ToolResult, error) {
		if call.Name == "fast" {
			<-slowStarted
			return ToolResult{Content: "done"}, nil
		}
		close(slowStarted)
		<-c.Done()
		return ToolResult{}, c.Err()
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	second, err := p.Run(context.Background(), Request{RunID: "clean-followup"}, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if first.Response == "" || second.Response == "" || first.Response == second.Response {
		t.Fatalf("expected tainted worker to be replaced, first=%q second=%q", first.Response, second.Response)
	}
}