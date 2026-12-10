import * as vscode from 'vscode';

/**
 * Says a session cannot start here because no folder is open in this window, with the ways on: the Claude Board
 * (its Start in picks a folder to start in; not for a worktree session) and Open Folder….
 */
export async function showNoFolder(text: string, options: { board?: boolean } = {}): Promise<void> {
  const board = options.board !== false ? ['Show Claude Board'] : [];
  const pick = await vscode.window.showInformationMessage(text, ...board, 'Open Folder…');
  if (pick === 'Show Claude Board') await vscode.commands.executeCommand('devdesk.board.open');
  else if (pick === 'Open Folder…') await vscode.commands.executeCommand('vscode.openFolder');
}
