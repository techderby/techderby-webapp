import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WriterApplicationPage from '../pages/dashboard/WriterApplicationPage';
import { apiClient } from '../lib/api';
import { AuthProvider } from '../contexts/AuthContext';

vi.mock('../lib/api', () => ({ apiClient: { getMyProfile: vi.fn(), getWriterApplication: vi.fn(), activateWriterAccess: vi.fn() } }));

const member = { id: 7, memberRole: 'member' };
const writer = { ...member, memberRole: 'editor' };

function renderPage() {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AuthProvider><WriterApplicationPage /></AuthProvider>
  </QueryClientProvider>);
}

describe('writer access activation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem('td_jwt', 'test-token');
    sessionStorage.setItem('td_user', JSON.stringify(member));
    vi.mocked(apiClient.getMyProfile)
      .mockResolvedValueOnce({ data: member } as never)
      .mockResolvedValue({ data: writer } as never);
    vi.mocked(apiClient.getWriterApplication).mockResolvedValue({ data: { data: { id: 12, status: 'approved' } } } as never);
    vi.mocked(apiClient.activateWriterAccess).mockResolvedValue({ data: { memberRole: 'editor' } } as never);
  });

  it('repairs access before refreshing the profile and shows the writer workspace', async () => {
    renderPage();
    expect(await screen.findByText('Writer access active')).toBeInTheDocument();
    expect(apiClient.activateWriterAccess).toHaveBeenCalledTimes(1);
    expect(vi.mocked(apiClient.activateWriterAccess).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(apiClient.getMyProfile).mock.invocationCallOrder[1]);
    expect(JSON.parse(sessionStorage.getItem('td_user')!).memberRole).toBe('editor');
  });

  it('allows retry after a failed activation', async () => {
    vi.mocked(apiClient.activateWriterAccess).mockRejectedValueOnce(new Error('Unavailable'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not refresh your access');
    expect(apiClient.getMyProfile).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Activate writer access' }));
    expect(await screen.findByText('Writer access active')).toBeInTheDocument();
  });

  it('reports a profile that still has member access instead of silently succeeding', async () => {
    vi.mocked(apiClient.getMyProfile).mockResolvedValue({ data: member } as never);
    renderPage();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(apiClient.getMyProfile).toHaveBeenCalledTimes(2));
  });

  it('does not activate pending applications', async () => {
    vi.mocked(apiClient.getWriterApplication).mockResolvedValue({ data: { data: { id: 12, status: 'pending' } } } as never);
    renderPage();
    expect(await screen.findByText('Application under review')).toBeInTheDocument();
    expect(apiClient.activateWriterAccess).not.toHaveBeenCalled();
  });

  it('does not activate users who already have writer access', async () => {
    sessionStorage.setItem('td_user', JSON.stringify(writer));
    vi.mocked(apiClient.getMyProfile).mockReset().mockResolvedValue({ data: writer } as never);
    renderPage();
    expect(await screen.findByText('Writer access active')).toBeInTheDocument();
    expect(apiClient.activateWriterAccess).not.toHaveBeenCalled();
    expect(apiClient.getMyProfile).toHaveBeenCalledTimes(1);
  });

  it('allows retry when activation succeeds but the profile refresh fails', async () => {
    vi.mocked(apiClient.getMyProfile).mockRejectedValueOnce(new Error('Unavailable'));
    renderPage();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Activate writer access' }));
    expect(await screen.findByText('Writer access active')).toBeInTheDocument();
    expect(apiClient.activateWriterAccess).toHaveBeenCalledTimes(2);
  });
});
