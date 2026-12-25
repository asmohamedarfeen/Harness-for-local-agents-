//! Binary entrypoint for the LocalCodex sovereign CLI (`lc-cli`).

use std::process::ExitCode;

use lc_cli::{execute_command, parse_args, usage, Command};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cli = match parse_args(&args) {
        Ok(parsed) => parsed,
        Err(msg) => {
            eprintln!("usage error: {msg}\n\n{}", usage());
            return ExitCode::from(2);
        }
    };

    if matches!(cli.command, Command::Help) {
        print!("{}", usage());
        return ExitCode::SUCCESS;
    }

    match execute_command(&cli) {
        Ok((status, output)) => {
            if status >= 400 {
                eprintln!("{output}");
                ExitCode::from(1)
            } else {
                println!("{output}");
                ExitCode::SUCCESS
            }
        }
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::from(1)
        }
    }
}
