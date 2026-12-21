//! One Pi JSONL run, with a single terminating ui_present tool.
use std::cell::{Cell, RefCell};
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::time::{Duration, Instant};

use serde_json::Value;

const TOOL: &str = "ui_present";
const EXTENSION: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/ui-present.ts");

#[derive(Debug)]
pub enum Event {
    Delta(String, Instant),
    ToolEnd(Value, Instant),
    Done,
}

pub struct PiStream {
    child: RefCell<Child>,
    events: Receiver<Result<Event, &'static str>>,
    started: Instant,
    state: Cell<RunState>,
}

#[derive(Clone, Copy)]
enum RunState {
    Reading,
    Verified,
    Done,
}

impl PiStream {
    pub fn start(model: &str, prompt: &str) -> Result<Self, String> {
        let mut child = Command::new("pi")
            .args([
                "--mode",
                "json",
                "--print",
                "--no-session",
                "--no-builtin-tools",
                "--no-mcp",
                "--no-extensions",
                "-e",
                EXTENSION,
                "--no-skills",
                "--no-context-files",
                "--no-prompt-templates",
                "--no-approve",
                "--tools",
                TOOL,
                "--system-prompt",
                "Use only ui_present to render the requested report. No other tasks.",
                "--thinking",
                "off",
                "--model",
                model,
                prompt,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动 Pi，请检查 pi 命令是否可用")?;
        let stdout = child.stdout.take().expect("piped Pi stdout");
        let (tx, events) = mpsc::sync_channel(128);
        let stream = Self {
            child: RefCell::new(child),
            events,
            started: Instant::now(),
            state: Cell::new(RunState::Reading),
        };
        std::thread::Builder::new()
            .name("pi-jsonl".into())
            .spawn(move || {
                let result = read_events(BufReader::new(stdout), &tx);
                let _ = tx.send(result.map(|()| Event::Done));
            })
            .map_err(|_| "无法启动 Pi 事件读取线程")?;
        Ok(stream)
    }

    pub fn try_recv(&self) -> Result<Option<Event>, String> {
        if matches!(self.state.get(), RunState::Done) {
            return Ok(None);
        }
        if self.started.elapsed() >= Duration::from_secs(120) {
            let _ = self.child.borrow_mut().kill();
            return Err("Pi 生成超时（120 秒）".into());
        }
        if matches!(self.state.get(), RunState::Reading) {
            match self.events.try_recv() {
                Ok(Ok(Event::Done)) => self.state.set(RunState::Verified),
                Ok(Ok(event)) => return Ok(Some(event)),
                Ok(Err(error)) => return Err(error.into()),
                Err(TryRecvError::Empty) => return Ok(None),
                Err(TryRecvError::Disconnected) => return Err("Pi 事件读取中断".into()),
            }
        }
        // EOF can precede process exit. Never block the UI waiting for that exit.
        match self.child.borrow_mut().try_wait() {
            Ok(None) => Ok(None),
            Ok(Some(status)) if status.success() => {
                self.state.set(RunState::Done);
                Ok(Some(Event::Done))
            }
            _ => Err("Pi 进程异常退出".into()),
        }
    }
}

impl Drop for PiStream {
    fn drop(&mut self) {
        let child = self.child.get_mut();
        let _ = child.kill();
        let _ = child.wait();
    }
}

enum Call {
    Waiting,
    Streaming { index: usize, id: String },
    Ended { index: usize, call: Value },
    Confirmed { id: String },
    Executed,
    Settled,
}

fn read_events(
    mut input: impl BufRead,
    tx: &SyncSender<Result<Event, &'static str>>,
) -> Result<(), &'static str> {
    let mut call = Call::Waiting;
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take(2 * 1024 * 1024)
            .read_until(b'\n', &mut line)
            .map_err(|_| "Pi 事件读取失败")?;
        let received = Instant::now();
        if n == 0 {
            break;
        }
        if line.last() != Some(&b'\n') {
            return Err("Pi 事件不完整或超过大小限制");
        }
        let record: Value = serde_json::from_slice(&line).map_err(|_| "Pi 输出不是有效的 JSONL")?;
        if let Some(event) = call.accept(&record, received)? {
            tx.send(Ok(event)).map_err(|_| "已取消生成")?;
        }
    }
    match call {
        Call::Settled => Ok(()),
        _ => Err("Pi 未完成工具调用，请检查模型配置和连接"),
    }
}

impl Call {
    fn accept(&mut self, record: &Value, received: Instant) -> Result<Option<Event>, &'static str> {
        let message = &record["message"];
        match record["type"].as_str().ok_or("Pi 事件缺少类型")? {
            "message_update" => {
                let update = &record["assistantMessageEvent"];
                match update["type"].as_str() {
                    Some("toolcall_start") => {
                        if !matches!(self, Self::Waiting) || update["toolName"] != TOOL {
                            return Err("仅允许一次 ui_present 调用");
                        }
                        let id = update["id"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or("工具调用缺少 ID")?;
                        let index = update["contentIndex"]
                            .as_u64()
                            .and_then(|n| usize::try_from(n).ok())
                            .ok_or("工具调用缺少索引")?;
                        *self = Self::Streaming {
                            index,
                            id: id.into(),
                        };
                    }
                    Some(kind @ ("toolcall_delta" | "toolcall_end")) => {
                        let Self::Streaming { index, id } = self else {
                            return Err("工具调用事件顺序错误");
                        };
                        if update["contentIndex"] != *index {
                            return Err("工具调用索引不匹配");
                        }
                        if kind == "toolcall_delta" {
                            let delta = update["delta"].as_str().ok_or("工具参数片段无效")?;
                            return Ok(Some(Event::Delta(delta.into(), received)));
                        }
                        let call = &update["toolCall"];
                        if call["type"] != "toolCall"
                            || call["name"] != TOOL
                            || call["id"] != id.as_str()
                            || !call["arguments"].is_object()
                        {
                            return Err("工具调用结果不匹配");
                        }
                        *self = Self::Ended {
                            index: *index,
                            call: call.clone(),
                        };
                        return Ok(Some(Event::ToolEnd(call["arguments"].clone(), received)));
                    }
                    Some("error") => return Err("Pi 模型生成失败"),
                    _ => {}
                }
            }
            "message_end" if message["role"] == "assistant" => {
                let Self::Ended { index, call } = self else {
                    return Err("模型没有完成唯一的 ui_present 调用");
                };
                let content = message["content"].as_array().ok_or("模型响应内容无效")?;
                if message["stopReason"] != "toolUse"
                    || content.get(*index) != Some(call)
                    || content.iter().filter(|c| c["type"] == "toolCall").count() != 1
                {
                    return Err("模型最终消息与工具调用不一致");
                }
                *self = Self::Confirmed {
                    id: call["id"].as_str().expect("validated tool ID").into(),
                };
            }
            "tool_execution_end" => {
                let Self::Confirmed { id } = self else {
                    return Err("未确认工具调用");
                };
                if record["toolCallId"] != id.as_str()
                    || record["toolName"] != TOOL
                    || record["isError"] != false
                {
                    return Err("Pi 工具执行失败");
                }
                *self = Self::Executed;
            }
            "agent_settled" => {
                if !matches!(self, Self::Executed) || record["aborted"] != false {
                    return Err("Pi 任务未正常结束");
                }
                *self = Self::Settled;
            }
            _ => {}
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn transcript() -> Vec<Value> {
        let tool =
            json!({"type":"toolCall", "name":TOOL, "id":"abc", "arguments":{"messages":[{}]}});
        let update = |event: Value| json!({"type":"message_update", "assistantMessageEvent":event});
        vec![
            update(json!({"type":"toolcall_start","toolName":TOOL,"id":"abc","contentIndex":1})),
            update(json!({"type":"toolcall_delta","contentIndex":1,"delta":"{\"messages\":[{}]}"})),
            update(json!({"type":"toolcall_end","contentIndex":1,"toolCall":tool})),
            json!({"type":"message_end","message":{"role":"assistant","stopReason":"toolUse",
                "content":[{"type":"thinking"},tool]}}),
            json!({"type":"tool_execution_end","toolCallId":"abc","toolName":TOOL,"isError":false}),
            json!({"type":"agent_settled","aborted":false}),
        ]
    }

    fn read(records: &[Value]) -> Result<Vec<Event>, &'static str> {
        let (tx, rx) = mpsc::sync_channel(8);
        let input: String = records.iter().map(|event| format!("{event}\r\n")).collect();
        read_events(input.as_bytes(), &tx)?;
        Ok(rx.try_iter().map(Result::unwrap).collect())
    }

    #[test]
    fn only_the_selected_tool_arguments_reach_the_ui() {
        let events = read(&transcript()).unwrap();
        let [Event::Delta(delta, first), Event::ToolEnd(args, last)] = events.as_slice() else {
            panic!("expected delta and tool end");
        };
        assert!(first <= last);
        assert_eq!(&serde_json::from_str::<Value>(delta).unwrap(), args);
    }

    #[test]
    fn only_an_acknowledged_call_can_finish() {
        let mut events = transcript();
        assert!(read(&events[..5]).is_err());
        events[3]["message"]["content"][1]["arguments"] = json!({"messages":[]});
        assert!(read(&events).is_err());
    }

    #[test]
    fn repeated_and_cross_block_calls_are_rejected() {
        let mut events = transcript();
        events.push(events[0].clone());
        assert!(read(&events).is_err());
        events.pop();
        events[1]["assistantMessageEvent"]["contentIndex"] = json!(0);
        assert!(read(&events).is_err());
    }
}
