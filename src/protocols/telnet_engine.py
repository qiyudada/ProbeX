from __future__ import annotations

import telnetlib

from ..models import RemoteCommandResult, RemoteTarget


class TelnetEngine:
    """Simple Telnet command runner using a login prompt and shell prompt."""

    def __init__(
        self,
        target: RemoteTarget,
        password: str | None = None,
        prompt: str = "# ",
        login_prompt: str = "login: ",
        password_prompt: str = "Password: ",
        encoding: str = "utf-8",
    ) -> None:
        self.target = target
        self.password = password
        self.prompt = prompt
        self.login_prompt = login_prompt
        self.password_prompt = password_prompt
        self.encoding = encoding

    def run(self, command: str) -> RemoteCommandResult:
        try:
            session = telnetlib.Telnet(self.target.host, self.target.port, self.target.timeout)
        except OSError as exc:
            raise ConnectionError(f"Unable to connect to telnet://{self.target.address}: {exc}") from exc

        try:
            if self.target.username:
                session.read_until(self.login_prompt.encode(self.encoding), timeout=self.target.timeout)
                session.write(self.target.username.encode(self.encoding) + b"\n")
            if self.password is not None:
                session.read_until(self.password_prompt.encode(self.encoding), timeout=self.target.timeout)
                session.write(self.password.encode(self.encoding) + b"\n")

            if self.prompt:
                session.read_until(self.prompt.encode(self.encoding), timeout=self.target.timeout)

            session.write(command.encode(self.encoding) + b"\n")
            raw = session.read_until(self.prompt.encode(self.encoding), timeout=self.target.timeout)
            text = raw.decode(self.encoding, errors="replace")
            cleaned = _strip_telnet_output(text=text, command=command, prompt=self.prompt)
            return RemoteCommandResult(command=command, stdout=cleaned, stderr="", exit_code=0)
        finally:
            session.close()


def _strip_telnet_output(text: str, command: str, prompt: str) -> str:
    cleaned = text.replace("\r", "")
    if cleaned.startswith(command):
        cleaned = cleaned[len(command):]
        cleaned = cleaned.lstrip("\n")
    prompt_trimmed = prompt.strip()
    if prompt_trimmed and cleaned.rstrip().endswith(prompt_trimmed):
        cleaned = cleaned.rstrip()
        cleaned = cleaned[: -len(prompt_trimmed)].rstrip()
        cleaned += "\n"
    return cleaned
