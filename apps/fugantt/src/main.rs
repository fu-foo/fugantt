use std::error::Error;

fn main() -> Result<(), Box<dyn Error>> {
    fugantt::cli::main()
}
