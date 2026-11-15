// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TerminalBehaviorSettingsGroup } from './TerminalBehaviorSettingsGroup';
import { DEFAULT_SETTINGS, useAppSettingsStore } from '@/stores/appSettingsStore';
import { updateUiSettings } from '@/services/api';

vi.mock('@/services/api', () => ({ updateUiSettings: vi.fn() }));

describe('Terminal behavior settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppSettingsStore.setState({ ...DEFAULT_SETTINGS, terminalBehavior: { autoReportByErrorType: {} } });
    vi.mocked(updateUiSettings).mockImplementation(async (patch) => patch);
  });
  afterEach(cleanup);

  it('defaults unknown classifications to report and persists an explicit skip', async () => {
    render(<TerminalBehaviorSettingsGroup />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Runtime error classification' }), { target: { value: 'provider_rate_limited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disable report' }));
    await waitFor(() => expect(useAppSettingsStore.getState().terminalBehavior.autoReportByErrorType.provider_rate_limited).toBe(false));
    expect(updateUiSettings).toHaveBeenCalledWith({ terminalBehavior: { autoReportByErrorType: { provider_rate_limited: false } } });
  });

  it('keeps the saved value and shows an error when persistence fails', async () => {
    vi.mocked(updateUiSettings).mockRejectedValue(new Error('write failed'));
    useAppSettingsStore.setState({ ...DEFAULT_SETTINGS, terminalBehavior: { autoReportByErrorType: { unknown: true } } });
    render(<TerminalBehaviorSettingsGroup />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Runtime error classification' }), { target: { value: 'provider_rate_limited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disable report' }));
    expect((await screen.findByRole('alert')).textContent).toContain('write failed');
    expect(useAppSettingsStore.getState().terminalBehavior.autoReportByErrorType).toEqual({ unknown: true });
  });
});
