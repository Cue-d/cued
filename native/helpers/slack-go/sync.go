package main

import (
	"context"
	"encoding/json"
	"io"
	"sync"

	slackapi "github.com/slack-go/slack"
)

// The first request fixes the workspace for the lifetime of this sync.
// Only the two conversation families are fetched concurrently. Every page
// keeps its own timeout, even when a full sync takes several minutes.
func (r helperRunner) runSync(stdin io.Reader, stdout io.Writer) error {
	frames := json.NewDecoder(stdin)
	var client *slackapi.Client
	ctx, cancel := context.WithCancel(context.Background())
	var workers sync.WaitGroup
	defer workers.Wait()
	defer cancel()
	var output sync.Mutex
	slots := make(chan struct{}, 2)
	for {
		var req commandRequest
		if err := frames.Decode(&req); err == io.EOF {
			return nil
		} else if err != nil {
			return err
		}
		if client == nil {
			var err error
			client, err = newSlackClient(req.Credentials, r.apiURL)
			if err != nil {
				reply := commandErrorEnvelope(err)
				reply.ID = req.ID
				return writeJSON(stdout, reply)
			}
		}
		slots <- struct{}{}
		workers.Go(func() {
			defer func() { <-slots }()
			requestCtx, done := context.WithTimeout(ctx, requestTimeout)
			defer done()
			result, err := runCommand(requestCtx, client, req.Command, req)
			reply := commandEnvelope{OK: true, ProtocolVersion: protocolVersion, Result: result}
			if err != nil {
				reply = commandErrorEnvelope(err)
			}
			reply.ID = req.ID
			output.Lock()
			defer output.Unlock()
			if writeJSON(stdout, reply) != nil {
				cancel()
			}
		})
	}
}
