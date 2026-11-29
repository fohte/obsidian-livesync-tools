export class SafeLogger {
  info(event: string): void {
    console.info(JSON.stringify({ event, level: 'info' }))
  }

  error(event: string): void {
    console.error(JSON.stringify({ event, level: 'error' }))
  }
}
